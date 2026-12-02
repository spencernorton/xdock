// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

/**
 * Analytical critically-damped spring integrator for dock strip motion.
 *
 * Uses the exact closed-form solution of x'' + 2*w*x' + w^2*(x - target) = 0:
 * unconditional stability at any refresh rate or frame-drop dt (60 Hz, 144 Hz,
 * or 100 ms GC pauses), continuous velocity when a target reverses mid-flight,
 * zero overshoot, and deterministic snap-to-rest for 0 idle frames.
 */

// Critically-damped step response reaches ~95% at w*t = 4.744 (and ~99% at 6.64).
const SETTLING_FACTOR = 4.744;

/**
 * @typedef {object} SpringState
 * @property {number} value current scalar position
 * @property {number} velocity current scalar velocity in units/second
 * @property {number} target last requested target
 */

/**
 * Create a spring resting at `initialValue`.
 *
 * @param {number} [initialValue] starting value
 * @returns {SpringState}
 */
export function createSpring(initialValue = 0) {
    const v = Number.isFinite(initialValue) ? initialValue : 0;
    return {
        value: v,
        velocity: 0,
        target: v,
    };
}

/**
 * Snap a spring immediately to `value` with zero velocity.
 *
 * @param {SpringState} spring spring state to mutate
 * @param {number} value target value
 * @returns {SpringState}
 */
export function snapSpring(spring, value) {
    const v = Number.isFinite(value) ? value : 0;
    spring.value = v;
    spring.velocity = 0;
    spring.target = v;
    return spring;
}

/**
 * Compute natural angular frequency omega (rad/s) for a perceived settling
 * duration in milliseconds.
 *
 * @param {number} durationMs settling duration in ms
 * @returns {number} omega in rad/s, or Infinity for instant snap
 */
export function omegaForDuration(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0)
        return Infinity;
    return SETTLING_FACTOR / (durationMs / 1000);
}

/**
 * Advance a critically-damped spring by `dtMs` milliseconds towards `target`.
 *
 * Returns `true` while the spring is still moving and `false` once settled
 * within `[epsilonPos, epsilonVel]` (snapping cleanly to `target` with 0
 * velocity so frame clocks stop completely at rest).
 *
 * @param {SpringState} spring spring state to advance in place
 * @param {number} target target scalar value
 * @param {number} durationMs settling duration in ms (<= 0 snaps immediately)
 * @param {number} dtMs elapsed frame delta in ms
 * @param {number} [epsilonPos] position settle threshold
 * @param {number} [epsilonVel] velocity settle threshold (units/s)
 * @returns {boolean} true if still active, false if settled
 */
export function stepSpring(
    spring,
    target,
    durationMs,
    dtMs,
    epsilonPos = 0.001,
    epsilonVel = 0.01
) {
    const safeTarget = Number.isFinite(target) ? target : spring.value;
    spring.target = safeTarget;

    if (!Number.isFinite(spring.value) || !Number.isFinite(spring.velocity)) {
        snapSpring(spring, safeTarget);
        return false;
    }

    if (!Number.isFinite(durationMs) || durationMs <= 0) {
        snapSpring(spring, safeTarget);
        return false;
    }

    if (!Number.isFinite(dtMs) || dtMs <= 0) {
        const d0 = Math.abs(spring.value - safeTarget);
        if (d0 <= epsilonPos && Math.abs(spring.velocity) <= epsilonVel) {
            snapSpring(spring, safeTarget);
            return false;
        }
        return true;
    }

    const dt = dtMs / 1000;
    const omega = omegaForDuration(durationMs);
    const d0 = spring.value - safeTarget;
    const v0 = spring.velocity;
    const exp = Math.exp(-omega * dt);
    const c2 = v0 + omega * d0;
    const nextValue = safeTarget + exp * (d0 + c2 * dt);
    const nextVelocity = exp * (v0 - omega * c2 * dt);

    if (Math.abs(nextValue - safeTarget) <= epsilonPos &&
        Math.abs(nextVelocity) <= epsilonVel) {
        snapSpring(spring, safeTarget);
        return false;
    }

    spring.value = nextValue;
    spring.velocity = nextVelocity;
    return true;
}

/**
 * Check whether a spring is already settled at `target`.
 *
 * @param {SpringState} spring spring to inspect
 * @param {number} [target] target to compare against (defaults to spring.target)
 * @param {number} [epsilonPos] position threshold
 * @param {number} [epsilonVel] velocity threshold
 * @returns {boolean}
 */
export function isSpringSettled(
    spring,
    target = spring.target,
    epsilonPos = 0.001,
    epsilonVel = 0.01
) {
    return Math.abs(spring.value - target) <= epsilonPos &&
        Math.abs(spring.velocity) <= epsilonVel;
}
