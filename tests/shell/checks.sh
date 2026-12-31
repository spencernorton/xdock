#!/usr/bin/env bash
# Behaviour checks. Every file in tests/shell/checks runs in a headless GNOME
# Shell of its own, on a private bus and in a throwaway home.
#   tests/shell/checks.sh <extension directory> [check name...]
# JOBS sets how many run side by side (4). A check may say in a comment
#   // monitors: 3               how many screens it needs (1)
#   // expect-errors: <regex>    which logged errors belong to it
#   // timeout: 60               seconds (60)
#   // only: named               skip in default run; run only when named
#   // known: <reason>           report a failure as KNOWN instead of FAIL
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
extension=$(realpath "$1")
shift

run_one() {
    local name=$1 file home log screens expected limit known errors status=0 args=()
    file="$here/checks/$name.js"
    option() { sed -n "s|^// $1: *||p" "$file" | head -n 1; }
    screens=$(option monitors) expected=$(option expect-errors) limit=$(option timeout) known=$(option known)
    for _ in $(seq "${screens:-1}"); do args+=(--virtual-monitor 1280x800); done
    home=$(mktemp -d)
    # shellcheck disable=SC2064 # this home, not a later one
    # A helper of the ended session can still write its cache once.
    trap "rm -rf '$home' 2>/dev/null || { sleep 0.5; rm -rf '$home'; }" EXIT
    log="$home/shell.log"
    mkdir -p "$home/data/gnome-shell/extensions/xdock@spencercnorton.github.io" "$home/data/applications"
    mkdir -m 0700 "$home/run"
    cp -r "$extension/." "$home/data/gnome-shell/extensions/xdock@spencercnorton.github.io/"
    cp -r "$here/checks@xdock.test" "$home/data/gnome-shell/extensions/"
    for i in $(seq -w 0 11); do
        printf '[Desktop Entry]\nType=Application\nName=Popup Test %s\nExec=/usr/bin/true\nIcon=applications-utilities-symbolic\nCategories=Utility;\n' \
            "$i" > "$home/data/applications/xdock-popup-test-$i.desktop"
    done
    # A check can bring desktop entries and other files of its own.
    if [ -d "$here/checks/$name.data" ]; then cp -r "$here/checks/$name.data/." "$home/data/"; fi
    # Another extension for the check: the Shell wants its folder named after it.
    if [ -d "$home/data/extension" ]; then
        uuid=$(sed -n 's/.*"uuid": "\([^"]*\)".*/\1/p' "$home/data/extension/metadata.json")
        mv "$home/data/extension" "$home/data/gnome-shell/extensions/$uuid"
    fi
    # shellcheck disable=SC2016 # expanded by the inner shell
    env HOME="$home" XDG_CONFIG_HOME="$home/config" XDG_DATA_HOME="$home/data" \
        XDG_CACHE_HOME="$home/cache" XDG_STATE_HOME="$home/state" XDG_RUNTIME_DIR="$home/run" \
        XDG_CURRENT_DESKTOP=GNOME GNOME_SHELL_DEV_HARNESS=1 LIBGL_ALWAYS_SOFTWARE=1 \
        XDOCK_CHECK="$file" XDOCK_CHECK_CLIENT="$here/checks@xdock.test/client.js" XDOCK_CHECK_OUT="${CHECK_OUT:-$home}" \
        timeout --foreground --kill-after=10s $((${limit:-60} + 30))s dbus-run-session -- bash -euo pipefail -c '
        gsettings set org.gnome.shell welcome-dialog-last-shown-version "999"
        gsettings set org.gnome.desktop.interface enable-hot-corners false
        gsettings set org.gnome.desktop.notifications show-banners false
        gsettings set org.gnome.shell favorite-apps "[\"xdock-popup-test-00.desktop\", \"xdock-popup-test-01.desktop\"]"
        gsettings set org.gnome.shell enabled-extensions "[\"xdock@spencercnorton.github.io\", \"checks@xdock.test\"]"
        log=$1 limit=$2; shift 2
        gnome-shell --headless --wayland "$@" > "$log" 2>&1 &
        shell=$!
        for _ in $(seq $((limit * 5))); do
            grep -q "XDOCK-CHECK result" "$log" && break
            kill -0 "$shell" 2>/dev/null || break
            sleep 0.2
        done
        kill "$shell" 2>/dev/null || true
        wait "$shell" || status=$?
        case "${status:-0}" in 0|143) ;; *) echo "XDOCK-CHECK compositor exited: $status" >> "$log" ;; esac
    ' bash "$log" "${limit:-60}" "${args[@]}" 2> "$home/session.log" || status=$?
    # Once the check is over, Shell ends at once, and parts of its own that are
    # still starting complain about that. Then only errors from XDock count.
    errors=$(awk '
        /JS ERROR:|-CRITICAL/ { kept = $0; if (!over) { print; kept = "" } next }
        /XDOCK-CHECK result/ { over = 1 }
        kept && /extensions\/xdock@/ { print kept; kept = "" }
        kept && /^\(|^$/ { kept = "" }
    ' "$log" | grep -Ev -- "${expected:-^$}" || true)
    if [ -z "$errors" ] && grep -q 'XDOCK-CHECK result: pass' "$log" &&
        ! grep -q 'XDOCK-CHECK compositor exited' "$log"; then
        echo "ok   $name"
        sed -n 's/.*\(XDOCK-CHECK number: .*\)/     \1/p' "$log"
        return 0
    fi
    if [ -n "$known" ]; then
        echo "KNOWN $name ($known)"
        sed -n 's/.*\(XDOCK-CHECK number: .*\)/     \1/p' "$log"
        return 0
    fi
    echo "FAIL $name (session status $status)"
    [ -z "${CHECK_OUT:-}" ] || cp "$log" "$CHECK_OUT/$name.log"
    grep -E -A6 'XDOCK-CHECK|JS ERROR:|-CRITICAL' "$log" | tail -n 60 | sed 's/^/     /' || tail -n 30 "$log"
    return 1
}
export -f run_one
export here extension

names=("$@")
if [ ${#names[@]} -eq 0 ]; then
    for file in "$here"/checks/*.js; do
        grep -q '^// only: *named[[:space:]]*$' "$file" && continue
        names+=("$(basename "$file" .js)")
    done
fi
# shellcheck disable=SC2016 # expanded by the inner shell
printf '%s\n' "${names[@]}" |
    xargs -P "${JOBS:-4}" -I{} bash -euo pipefail -c 'run_one "$1"' _ {}
