// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {GLib, Meta} from './dependencies/gi.js';
import {OverviewControls} from './dependencies/shell/ui.js';

import {lateFrameHolder} from './motion.js';

// Frames over which to spread the first paint of the drop shadows.
const REVEAL_FRAMES = 14;

// GJS frees memory in one pause, 60 to 110 ms long on a desktop with many
// extensions, from a low-priority timer of whole seconds. GLib fires all such
// timers at the same point of a second. When that point falls within a zoom,
// keep the main loop on more important work until the zoom is over.
const PAUSE_POINT_MS = 1000;
const PAUSE_GUARD_US = 600_000;
const PAUSE_GUARD_REST_US = 250;
const STILL_US = 40_000;

class PauseGuard {
    constructor() {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 1, () => GLib.SOURCE_REMOVE);
        this._point = GLib.MainContext.default().find_source_by_id(id).get_ready_time();
        GLib.Source.remove(id);
        this._id = 0;
    }

    // Call for each frame of a zoom.
    moved() {
        this._moved = GLib.get_monotonic_time();
        if (this._id)
            return;
        const since = (this._moved - this._point) / 1000 % PAUSE_POINT_MS;
        const wait = PAUSE_POINT_MS - (since + PAUSE_POINT_MS) % PAUSE_POINT_MS;
        this._id = GLib.timeout_add(GLib.PRIORITY_LOW - 1, Math.max(0, Math.floor(wait) - 2), () => {
            const stop = GLib.get_monotonic_time() + PAUSE_GUARD_US;
            this._id = GLib.idle_add(GLib.PRIORITY_LOW - 1, () => {
                const now = GLib.get_monotonic_time();
                if (now < stop && now - this._moved < STILL_US) {
                    // Holding the loop must not also hold a processor core.
                    GLib.usleep(PAUSE_GUARD_REST_US);
                    return GLib.SOURCE_CONTINUE;
                }
                this._id = 0;
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._id)
            GLib.Source.remove(this._id);
        this._id = 0;
    }
}

/**
 * Smooths the zoom in and out of the overview.
 *
 * GNOME rebuilds the overview each time it opens, and every workspace edge and
 * app icon renders a drop shadow the first time it paints. All of that lands
 * in the first frame, where the edges are off screen and the icons have no
 * size yet, so the shadows can come in over the next few frames instead.
 */
export class OverviewMotion {
    constructor() {
        this._hidden = [];
        this._laterId = 0;
        this._pauseGuard = new PauseGuard();
        this._disconnectTransition = null;
    }

    _smoothTransition(transition) {
        this._disconnectTransition?.();
        if (!transition)
            return;

        // Shell owns the transition. It may keep animating across an
        // extension reload or replace this transition on reversal.
        const rates = global.stage.peek_stage_views().map(view => view.get_refresh_rate());
        const hold = lateFrameHolder(1000 / Math.max(60, ...rates));
        const frame = transition.connect('new-frame', (_timeline, elapsed) => {
            this._pauseGuard.moved();
            const held = hold(elapsed);
            if (held !== elapsed)
                transition.advance(held);
        });
        const stopped = transition.connect('stopped', () => this._disconnectTransition?.());
        this._disconnectTransition = () => {
            this._disconnectTransition = null;
            transition.disconnect(frame);
            transition.disconnect(stopped);
        };
    }

    /**
     * @param {InjectionsHandler} injections owner of the patched methods
     */
    inject(injections) {
        const controls = OverviewControls.ControlsManager.prototype;
        const motion = this;
        /* eslint-disable no-invalid-this */
        injections.add([
            controls, 'prepareToEnterOverview',
            function (originalMethod, ...args) {
                originalMethod.call(this, ...args);
                // A swipe also prepares an overview that is already open.
                if (this._stateAdjustment.value === OverviewControls.ControlsState.HIDDEN)
                    motion.staggerShadows(this._workspacesDisplay?._workspacesViews ?? []);
            },
        ], [
            controls, 'animateToOverview',
            function (originalMethod, ...args) {
                originalMethod.call(this, ...args);
                motion._smoothTransition(this._stateAdjustment.get_transition('value'));
            },
        ], [
            controls, 'animateFromOverview',
            function (originalMethod, ...args) {
                motion.finish();
                originalMethod.call(this, ...args);
                motion._smoothTransition(this._stateAdjustment.get_transition('value'));
            },
        ]);
        /* eslint-enable no-invalid-this */
    }

    staggerShadows(views) {
        this.finish();

        const spaces = views.flatMap(view => {
            const inner = view._workspacesView ?? view;
            return inner._workspaces ?? inner._workspace ?? [];
        }).sort((a, b) => (b.metaWorkspace?.active ?? true) - (a.metaWorkspace?.active ?? true));

        for (const {_background: background} of spaces) {
            if (background) {
                const original = background.style;
                const separator = original && !original.trimEnd().endsWith(';') ? '; ' : '';
                const hidden = `${original ?? ''}${separator}box-shadow: none;`;
                this._hide(background, () => background.set_style(hidden), () => {
                    if (background.style === hidden)
                        background.set_style(original);
                });
            }
        }
        for (const {_windows: windows} of spaces) {
            for (const {_icon: icon} of windows ?? []) {
                if (icon) {
                    const {opacity} = icon;
                    this._hide(icon, () => (icon.opacity = 0), () => {
                        if (!icon.opacity)
                            icon.opacity = opacity;
                    });
                }
            }
        }
        if (!this._hidden.length)
            return;

        const perFrame = Math.ceil(this._hidden.length / REVEAL_FRAMES);
        let firstFrame = true;
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            if (!firstFrame)
                this._hidden.splice(0, perFrame).forEach(entry => this._reveal(entry));
            firstFrame = false;
            if (this._hidden.length)
                return GLib.SOURCE_CONTINUE;
            this._laterId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _hide(actor, hide, show) {
        hide();
        const entry = {actor, show};
        entry.destroyId = actor.connect('destroy', () => {
            this._hidden = this._hidden.filter(other => other !== entry);
        });
        this._hidden.push(entry);
    }

    _reveal({actor, show, destroyId}) {
        actor.disconnect(destroyId);
        show();
    }

    finish() {
        if (this._laterId) {
            global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        }
        this._hidden.splice(0).forEach(entry => this._reveal(entry));
    }

    destroy() {
        this._disconnectTransition?.();
        this._pauseGuard.destroy();
        this.finish();
    }
}
