// timeout: 30
// The Shell ends without disabling its extensions, but its main loop still
// runs for a while after its actors are gone. Work of XDock that is due then
// must not run. The log of the ending session has to stay free of errors.
import GLib from 'gi://GLib';

export function run(t) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
        t.manager?._toggle();
        return GLib.SOURCE_CONTINUE;
    });
    // The Shell logs errors of its own when it ends right after it started.
    return t.wait(2000);
}
