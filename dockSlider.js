// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    GLib,
    GObject,
    St,
} from './dependencies/gi.js';

import {Main} from './dependencies/shell/ui.js';

import {
    Docking,
    Utils,
} from './imports.js';

import {animationsEnabled} from './animationSettings.js';
import {DockSlideSpring} from './dockSlideSpring.js';

const Labels = Object.freeze({
    PANEL_HEIGHT: Symbol('panel-height'),
});

/**
 * St.Bin wrapper whose allocation tracks the sliding progress (`slide-x` in
 * [0, 1]) driven by an analytical critically-damped spring so input regions
 * never leak past the visible dock edge and mid-flight reveal/hide reversals
 * stay C^1 continuous with zero idle frames.
 */
export const DashSlideContainer = GObject.registerClass({
    Properties: {
        'monitor-index': GObject.ParamSpec.uint(
            'monitor-index', 'monitor-index', 'monitor-index',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT_ONLY,
            0, GLib.MAXUINT32, 0),
        'side': GObject.ParamSpec.enum(
            'side', 'side', 'side',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT_ONLY,
            St.Side, St.Side.LEFT),
        'slide-x': GObject.ParamSpec.double(
            'slide-x', 'slide-x', 'slide-x',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT,
            0, 1, 1),
    },
}, class DashSlideContainer extends St.Bin {
    _init(params = {}) {
        super._init(params);

        this._slideoutSize = 0; // minimum size when slided out
        this._slideSpring = new DockSlideSpring(this.slideX);
        this._slideTimeline = null;
        this._slideLastTime = 0;
        this._slideOnComplete = null;
        this._destroyed = false;

        this.connect('notify::slide-x', () => this.queue_relayout());

        if (this.side === St.Side.TOP) {
            this._signalsHandler = new Utils.GlobalSignalsHandler(this);
            this._signalsHandler.add(Docking.DockManager.settings, 'changed::dock-fixed', () => {
                this._syncTopPanelBinding();
                this.queue_relayout();
            });
            this._syncTopPanelBinding();
        }

        this.connect('destroy', () => {
            this._destroyed = true;
            this.stopSlide();
            this._slideTimeline = null;
        });
    }

    _syncTopPanelBinding() {
        this._signalsHandler.removeWithLabel(Labels.PANEL_HEIGHT);
        if (Docking.DockManager.settings.dockFixed) {
            this._signalsHandler.addWithLabel(Labels.PANEL_HEIGHT,
                Main.panel, 'notify::height', () => this.queue_relayout());
        }
    }

    get isSliding() {
        return Boolean(this._slideTimeline?.is_playing() && this._slideSpring.active);
    }

    /**
     * Drive `slide-x` continuously to `target` (0 or 1) using `DockSlideSpring`.
     *
     * Calling while already sliding preserves exact C^1 position and velocity
     * across reversals. Setting `durationMs <= 0` snaps immediately.
     *
     * @param {number} target target progress (0 or 1)
     * @param {number} durationMs full-travel spring duration in ms (<= 0 snaps)
     * @param {Function} [onComplete] completion callback
     */
    animateSlideTo(target, durationMs, onComplete = null) {
        if (this._destroyed)
            return;

        if (!this.isSliding)
            this._slideSpring.snap(this.slideX);

        this._slideOnComplete = onComplete;
        const needsFrames = this._slideSpring.animateTo(target, durationMs);
        if (!needsFrames) {
            this._finishSlide(this._slideSpring.value);
            return;
        }

        if (!this._slideTimeline) {
            // Bind to global.stage rather than `this`: when slideX approaches
            // or starts at 0, this bin collapses to 0px and has no stage views,
            // so a timeline attached to `this` would have no frame clock.
            this._slideTimeline = new Clutter.Timeline({
                actor: global.stage,
                duration: 1000,
                repeat_count: -1,
            });
            this._slideTimeline.connectObject('new-frame', timeline => {
                if (this._destroyed) {
                    timeline.stop();
                    return;
                }
                if (!animationsEnabled()) {
                    this._slideSpring.snap(this._slideSpring.target);
                    this._finishSlide(this._slideSpring.value);
                    return;
                }
                const now = GLib.get_monotonic_time();
                const slowDown = St.Settings.get().slow_down_factor || 1;
                const elapsed = this._slideLastTime
                    ? (now - this._slideLastTime) / 1000 / slowDown
                    : timeline.get_delta();
                this._slideLastTime = now;
                const dtMs = Math.min(Math.max(1, elapsed), 100);
                const {value, active} = this._slideSpring.step(dtMs);
                if (!active) {
                    this._finishSlide(value);
                    return;
                }
                if (this.slideX !== value)
                    this.slideX = value;
            }, this);
        }

        if (!this._slideTimeline.is_playing()) {
            this._slideLastTime = GLib.get_monotonic_time();
            this._slideTimeline.start();
        }
    }

    _finishSlide(finalValue) {
        this._slideLastTime = 0;
        this._slideTimeline?.stop();
        const callback = this._slideOnComplete;
        this._slideOnComplete = null;
        if (!this._destroyed && this.slideX !== finalValue)
            this.slideX = finalValue;
        callback?.();
    }

    stopSlide() {
        this._slideLastTime = 0;
        this._slideTimeline?.stop();
        this._slideOnComplete = null;
        this._slideSpring.stop();
    }

    vfunc_allocate(box) {
        const contentBox = this.get_theme_node().get_content_box(box);

        this.set_allocation(box);

        if (!this.child)
            return;

        const availWidth = contentBox.x2 - contentBox.x1;
        let availHeight = contentBox.y2 - contentBox.y1;
        const [, , natChildWidth, natChildHeight] =
            this.child.get_preferred_size();

        const childWidth = natChildWidth;
        const childHeight = natChildHeight;

        const childBox = new Clutter.ActorBox();

        const slideoutSize = this._slideoutSize;

        if (this.side === St.Side.LEFT) {
            childBox.x1 = (this.slideX - 1) * (childWidth - slideoutSize);
            childBox.x2 = slideoutSize + this.slideX * (childWidth - slideoutSize);
            childBox.y1 = 0;
            childBox.y2 = childBox.y1 + childHeight;
        } else if (this.side === St.Side.RIGHT || this.side === St.Side.BOTTOM) {
            childBox.x1 = 0;
            childBox.x2 = childWidth;
            childBox.y1 = 0;
            childBox.y2 = childBox.y1 + childHeight;
        } else if (this.side === St.Side.TOP) {
            const monitor = Main.layoutManager.monitors[this.monitorIndex];
            let yOffset = 0;
            if (Main.panel.x === monitor.x && Main.panel.y === monitor.y &&
                Docking.DockManager.settings.dockFixed)
                yOffset = Main.panel.height;
            childBox.x1 = 0;
            childBox.x2 = childWidth;
            childBox.y1 = (this.slideX - 1) * (childHeight - slideoutSize) + yOffset;
            childBox.y2 = slideoutSize + this.slideX * (childHeight - slideoutSize) + yOffset;
            availHeight += yOffset;
        }

        this.child.allocate(childBox);

        if (this.slideX >= 1) {
            this.child.remove_clip();
        } else {
            this.child.set_clip(-childBox.x1, -childBox.y1,
                -childBox.x1 + availWidth, -childBox.y1 + availHeight);
        }
    }

    /**
     * Just the child width taking into account the slided-out portion.
     *
     * @param forHeight
     */
    vfunc_get_preferred_width(forHeight) {
        let [minWidth, natWidth] = super.vfunc_get_preferred_width(forHeight || 0);
        if (this.side === St.Side.LEFT || this.side === St.Side.RIGHT) {
            minWidth = (minWidth - this._slideoutSize) * this.slideX + this._slideoutSize;
            natWidth = (natWidth - this._slideoutSize) * this.slideX + this._slideoutSize;
        }
        return [minWidth, natWidth];
    }

    /**
     * Just the child height taking into account the slided-out portion.
     *
     * @param forWidth
     */
    vfunc_get_preferred_height(forWidth) {
        let [minHeight, natHeight] = super.vfunc_get_preferred_height(forWidth || 0);
        if (this.side === St.Side.TOP || this.side === St.Side.BOTTOM) {
            minHeight = (minHeight - this._slideoutSize) * this.slideX + this._slideoutSize;
            natHeight = (natHeight - this._slideoutSize) * this.slideX + this._slideoutSize;

            if (this.side === St.Side.TOP && Docking.DockManager.settings.dockFixed) {
                const monitor = Main.layoutManager.monitors[this.monitorIndex];
                if (Main.panel.x === monitor.x && Main.panel.y === monitor.y) {
                    minHeight += Main.panel.height;
                    natHeight += Main.panel.height;
                }
            }
        }
        return [minHeight, natHeight];
    }
});
