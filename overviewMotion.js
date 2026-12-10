// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {GLib, Meta} from './dependencies/gi.js';
import {OverviewControls} from './dependencies/shell/ui.js';

import {lateFrameHolder} from './motion.js';

// Frames over which to spread the first paint of the drop shadows.
const REVEAL_FRAMES = 14;

function holdThroughLateFrames(transition) {
    if (!transition)
        return;
    const rates = global.stage.peek_stage_views().map(view => view.get_refresh_rate());
    const hold = lateFrameHolder(1000 / Math.max(60, ...rates));
    transition.connect('new-frame', (_timeline, elapsed) => {
        const held = hold(elapsed);
        if (held !== elapsed)
            transition.advance(held);
    });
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
                holdThroughLateFrames(this._stateAdjustment.get_transition('value'));
            },
        ], [
            controls, 'animateFromOverview',
            function (originalMethod, ...args) {
                motion.finish();
                originalMethod.call(this, ...args);
                holdThroughLateFrames(this._stateAdjustment.get_transition('value'));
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
                this._hide(background,
                    () => background.set_style('box-shadow: none;'),
                    () => background.set_style(null));
            }
        }
        for (const {_windows: windows} of spaces) {
            for (const {_icon: icon} of windows ?? []) {
                if (icon)
                    this._hide(icon, () => (icon.opacity = 0), () => (icon.opacity = 255));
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
}
