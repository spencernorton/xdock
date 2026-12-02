// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

import {
    createSpring,
    isSpringSettled,
    snapSpring,
    stepSpring,
} from './stripSprings.js';

/**
 * Pure-ESM analytical critically-damped spring driver for dock slide-in /
 * slide-out transitions (progress in [0, 1]).
 *
 * Constant stiffness ω derived from `fullDuration` keeps mid-flight reversals
 * C^1 continuous (preserving position and velocity without snapping), while
 * clamping at the [0, 1] walls prevents out-of-range property writes.
 *
 * Zero GNOME Shell or Clutter dependencies — 100% Node-testable.
 */

export const SLIDE_EPS_POS = 0.002;
export const SLIDE_EPS_VEL = 0.06;

// Scale durationMs so a critically-damped spring reaches ~99% of travel at the
// user's configured animation-time (matching EASE_OUT_CUBIC snappiness) and
// settles to exact rest shortly after (~1.3x fullDuration) for 0 idle frames.
const SLIDE_DURATION_SCALE = 4.744 / 6.6;

/**
 * Clamp a slide progress value to [0, 1].
 *
 * @param {number} value raw progress
 * @returns {number}
 */
function clamp01(value) {
    if (!Number.isFinite(value))
        return 0;
    return Math.min(1, Math.max(0, value));
}

export class DockSlideSpring {
    /**
     * @param {number} [initial] initial slide progress in [0, 1]
     */
    constructor(initial = 1) {
        this._spring = createSpring(clamp01(initial));
        this._durationMs = 0;
        this._active = false;
    }

    /** @returns {number} */
    get value() {
        return this._spring.value;
    }

    /** @returns {number} */
    get velocity() {
        return this._spring.velocity;
    }

    /** @returns {number} */
    get target() {
        return this._spring.target;
    }

    /** @returns {boolean} */
    get active() {
        return this._active;
    }

    /**
     * Begin or retarget a continuous spring slide to `target` in [0, 1].
     *
     * Preserves current position and velocity on mid-flight reversals. Returns
     * `true` if frame ticks are required, or `false` if already settled/snapped.
     *
     * @param {number} target desired progress in [0, 1]
     * @param {number} durationMs full-travel settling duration in ms (<= 0 snaps)
     * @returns {boolean}
     */
    animateTo(target, durationMs) {
        const clampedTarget = clamp01(target);
        if (!Number.isFinite(durationMs) || durationMs <= 0) {
            this.snap(clampedTarget);
            return false;
        }

        this._durationMs = durationMs;
        this._spring.target = clampedTarget;

        if (isSpringSettled(this._spring, clampedTarget, SLIDE_EPS_POS, SLIDE_EPS_VEL)) {
            this.snap(clampedTarget);
            return false;
        }

        this._active = true;
        return true;
    }

    /**
     * Advance the slide spring by `dtMs` milliseconds.
     *
     * @param {number} dtMs elapsed frame time in ms
     * @returns {{value: number, active: boolean}}
     */
    step(dtMs) {
        if (!this._active)
            return {value: this._spring.value, active: false};

        stepSpring(
            this._spring,
            this._spring.target,
            this._durationMs * SLIDE_DURATION_SCALE,
            dtMs,
            SLIDE_EPS_POS,
            SLIDE_EPS_VEL
        );

        // Enforce hard [0, 1] walls so high-velocity reversals near an edge
        // never write out-of-range slide-x values.
        if (this._spring.value < 0) {
            this._spring.value = 0;
            if (this._spring.velocity < 0)
                this._spring.velocity = 0;
        } else if (this._spring.value > 1) {
            this._spring.value = 1;
            if (this._spring.velocity > 0)
                this._spring.velocity = 0;
        }

        if (isSpringSettled(this._spring, this._spring.target, SLIDE_EPS_POS, SLIDE_EPS_VEL)) {
            snapSpring(this._spring, this._spring.target);
            this._active = false;
        }

        return {value: this._spring.value, active: this._active};
    }

    /**
     * Immediately snap to `value` in [0, 1] with zero velocity.
     *
     * @param {number} value target progress
     */
    snap(value) {
        snapSpring(this._spring, clamp01(value));
        this._active = false;
    }

    /**
     * Halt an active slide in place without changing its current progress.
     */
    stop() {
        this._spring.velocity = 0;
        this._spring.target = this._spring.value;
        this._active = false;
    }
}
