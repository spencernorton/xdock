// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import Gvc from 'gi://Gvc';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {Atk, Clutter, Gio, GLib, Shell} from './dependencies/gi.js';
import {Extension} from './dependencies/shell/extensions/extension.js';
import {Main} from './dependencies/shell/ui.js';
import {Docking} from './imports.js';

const {gettext: __} = Extension;

const VOLUME_STEP = 0.05;
const DWELL_US = 200_000;
const GESTURE_GAP_US = 200_000;
// Require |dy| >= 2 * |dx| (~26.6 deg of vertical) to reject horizontal/diagonal swipes.
const VERTICAL_SLOPE = 2;

const KEY_STEPS = new Map([
    [Clutter.KEY_plus, 1], [Clutter.KEY_KP_Add, 1],
    [Clutter.KEY_minus, -1], [Clutter.KEY_KP_Subtract, -1],
]);

const VOLUME_ICONS = [
    'audio-volume-muted-symbolic',
    'audio-volume-low-symbolic',
    'audio-volume-medium-symbolic',
    'audio-volume-high-symbolic',
    'audio-volume-overamplified-symbolic',
];

let hoverSince = new WeakMap();
let gesture = null; // {icon, mode: 'vertical' | 'ignore', lastTimeUs}
let mixerControlGetter = null;

export function setMixerControlGetter(getter) {
    mixerControlGetter = getter ?? null;
}

export function resetAppVolume() {
    gesture = null;
    hoverSince = new WeakMap();
}

export function trackIconHover(icon) {
    if (icon.hover) {
        hoverSince.set(icon, GLib.get_monotonic_time());
        return;
    }
    hoverSince.delete(icon);
    // Leaving an icon mid-gesture ignores continuing events until a pause.
    if (gesture?.icon === icon) {
        gesture.icon = null;
        gesture.mode = 'ignore';
    }
}

function readScroll(event) {
    const dir = event.get_scroll_direction();
    if (dir === Clutter.ScrollDirection.UP)
        return {kind: 'vertical', steps: 1};
    if (dir === Clutter.ScrollDirection.DOWN)
        return {kind: 'vertical', steps: -1};
    if (dir !== Clutter.ScrollDirection.SMOOTH)
        return {kind: 'ignore', steps: 0};
    const [dx, dy] = event.get_scroll_delta();
    if (dx === 0 && dy === 0)
        return {kind: 'zero', steps: 0};
    let steps = -dy;
    // Match physical direction for natural scrolling, like Shell's sliders.
    if (event.get_scroll_flags() & Clutter.ScrollFlags.INVERTED)
        steps *= -1;
    return {kind: Math.abs(dy) >= VERTICAL_SLOPE * Math.abs(dx) ? 'vertical' : 'ignore', steps};
}

function appIdentity(app) {
    const rawId = app.get_id?.() ?? '';
    const desktopId = !app.is_window_backed?.() && rawId.endsWith('.desktop')
        ? rawId.slice(0, -'.desktop'.length) : null;
    const info = app.app_info ?? app.get_app_info?.() ?? null;
    // LocationAppInfo extends DesktopAppInfo without a keyfile; guard with get_filename().
    const hasKeyFile = typeof info?.get_filename === 'function' && Boolean(info.get_filename());
    const iconNames = new Set();
    const rawIcon = hasKeyFile ? info.get_string('Icon') : null;
    if (rawIcon) {
        iconNames.add(rawIcon.toLowerCase());
    } else {
        const gicon = app.get_icon?.() ?? info?.get_icon?.();
        const first = gicon instanceof Gio.ThemedIcon ? gicon.get_names?.()[0] : null;
        if (first)
            iconNames.add(first.toLowerCase());
    }
    const wmClass = hasKeyFile
        ? info.get_startup_wm_class?.() ?? info.get_string('StartupWMClass') : null;
    if (wmClass)
        iconNames.add(wmClass.toLowerCase());
    return {app, desktopId, iconNames, name: app.get_name?.()?.trim().toLowerCase() || null};
}

function matchStreamOwner(stream, identities) {
    // Some streams name their app outright.
    const named = stream.application_id &&
        Shell.AppSystem.get_default().lookup_app(`${stream.application_id}.desktop`);
    if (named)
        return named;

    const rules = [
        [stream.application_id || null, (id, val) => id.desktopId === val],
        [stream.icon_name?.trim().toLowerCase() || null, (id, val) => id.iconNames.has(val)],
        [stream.name?.trim().toLowerCase() || null, (id, val) => id.name === val],
    ];
    for (const [value, matches] of rules) {
        if (!value)
            continue;
        const found = identities.filter(id => matches(id, value));
        if (found.length === 1)
            return found[0].app;
        if (found.length > 1)
            return null;
    }
    return null;
}

function findAppStreams(icon, mixer) {
    const inputs = mixer.get_sink_inputs?.() ?? [];
    if (!inputs.length || !icon.app)
        return [];
    const manager = Docking.DockManager.getDefault();
    const dock = manager?.allDocks?.find(d => d.monitorIndex === icon.monitorIndex) ?? manager?.mainDock;
    // An app that this dock leaves out, on another workspace for example, still
    // owns its streams.
    const apps = new Set([icon.app, ...Shell.AppSystem.get_default().get_running()]);
    for (const item of dock?.dash?.getAppIcons?.() ?? []) {
        if (item.app)
            apps.add(item.app);
    }
    const identities = [...apps].map(appIdentity);
    return inputs.filter(s => s && !s.is_event_stream && matchStreamOwner(s, identities) === icon.app);
}

function applyVolumeDelta(streams, delta, maxNorm) {
    let maxLevel = 0;
    let allMuted = true;
    for (const stream of streams) {
        const current = stream.volume;
        let muted = Boolean(stream.is_muted);
        let next = current;
        if (delta > 0) {
            if (muted) {
                stream.change_is_muted(false);
                muted = false;
            }
            // Never amplify above 100%, and never drop an already-amplified stream.
            next = Math.min(Math.max(maxNorm, current), Math.round(current + delta));
        } else if (delta < 0) {
            next = Math.max(0, Math.round(current + delta));
        }
        if (next !== current) {
            stream.volume = next;
            stream.push_volume();
        }
        if (!muted) {
            allMuted = false;
            maxLevel = Math.max(maxLevel, next / maxNorm);
        }
    }
    return {level: allMuted ? 0 : maxLevel, muted: allMuted};
}

function showVolumeOsd(icon, level, muted, mixer, maxNorm) {
    const monitors = Main.layoutManager.monitors.length;
    const monitor = icon.monitorIndex >= 0 && icon.monitorIndex < monitors
        ? icon.monitorIndex : Main.layoutManager.primaryIndex;
    const idx = muted || level <= 0
        ? 0 : Math.min(Math.max(Math.ceil(3 * level), 1), VOLUME_ICONS.length - 1);
    const maxAmp = mixer.get_vol_max_amplified?.() ?? maxNorm;
    const maxLevel = level > 1 ? Math.max(level, maxAmp / maxNorm) : 1;
    Main.osdWindowManager.showOne(
        monitor, new Gio.ThemedIcon({name: VOLUME_ICONS[idx]}), icon.app.get_name(), level, maxLevel);
}

/**
 * @param {object} icon the icon of the app
 * @param {number} steps how much louder, below zero for quieter
 * @returns {object|null} the new level, or null for an app without sound
 */
function changeVolume(icon, steps) {
    const mixer = mixerControlGetter ? mixerControlGetter() : Volume.getMixerControl();
    if (!mixer || mixer.get_state() !== Gvc.MixerControlState.READY)
        return null;
    const maxNorm = mixer.get_vol_max_norm();
    const streams = maxNorm > 0 ? findAppStreams(icon, mixer) : [];
    if (!streams.length)
        return null;

    const result = applyVolumeDelta(streams, steps * VOLUME_STEP * maxNorm, maxNorm);
    showVolumeOsd(icon, result.level, result.muted, mixer, maxNorm);
    return result;
}

/**
 * Plus and minus do the same for the icon that has the keyboard, and a screen
 * reader says the new level.
 *
 * @param {object} icon the icon of the app
 * @param {Clutter.Event} event the key press
 */
export function handleIconKey(icon, event) {
    const steps = KEY_STEPS.get(event.get_key_symbol());
    const result = steps ? changeVolume(icon, steps) : null;
    if (!result)
        return Clutter.EVENT_PROPAGATE;

    if (Atk.Live) {
        // Translators: an app and how loud it is now, for screen readers.
        icon.get_accessible().emit('notification', __('%s, volume %d%%').format(
            icon.app.get_name(), Math.round(result.level * 100)), Atk.Live.ASSERTIVE);
    }
    return Clutter.EVENT_STOP;
}

export function handleIconScroll(icon, event) {
    if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
        return Clutter.EVENT_PROPAGATE;

    const scroll = readScroll(event);
    const now = GLib.get_monotonic_time();
    const continuing = gesture && now - gesture.lastTimeUs < GESTURE_GAP_US;

    if (scroll.kind === 'zero') {
        const ours = continuing && gesture.icon === icon && gesture.mode === 'vertical';
        // The finger left the touchpad: what comes next is a new gesture.
        if (event.get_scroll_finish_flags() !== Clutter.ScrollFinishFlags.NONE)
            gesture = null;
        return ours ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
    }

    if (continuing) {
        gesture.lastTimeUs = now;
        if (gesture.icon !== icon || gesture.mode !== 'vertical') {
            gesture.icon = null;
            gesture.mode = 'ignore';
            return Clutter.EVENT_PROPAGATE;
        }
        // The finger turned sideways.
        if (scroll.kind === 'ignore')
            return Clutter.EVENT_STOP;
    } else {
        const enteredAt = hoverSince.get(icon);
        const rested = enteredAt !== undefined && now - enteredAt >= DWELL_US && icon.hover;
        const mode = rested && scroll.kind === 'vertical' ? 'vertical' : 'ignore';
        gesture = {icon: mode === 'vertical' ? icon : null, mode, lastTimeUs: now};
        if (mode !== 'vertical')
            return Clutter.EVENT_PROPAGATE;
    }

    if (scroll.steps === 0)
        return Clutter.EVENT_STOP;

    return changeVolume(icon, scroll.steps) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
}
