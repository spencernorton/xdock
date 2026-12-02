// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

import {
    createSpring,
    isSpringSettled,
    snapSpring,
    stepSpring,
} from './stripSprings.js';

/**
 * Pure-ESM tactile icon motion physics:
 * - Critically-damped spring hover/press scale + lift (C^1 continuous reversals)
 * - Continuous ballistic gravity launch bounce with subtle landing squash
 * - Orientation-aware, DPI-scaled parabolic drag-drop arc
 *
 * Zero GNOME Shell or Clutter dependencies — 100% Node-testable.
 */

export const ICON_HOVER_SCALE = 1.08;
export const ICON_PRESS_SCALE = 0.94;
export const ICON_HOVER_LIFT = 3;
export const ICON_SPRING_DURATION_MS = 160;

const SCALE_EPS_POS = 0.0005;
const SCALE_EPS_VEL = 0.005;
const LIFT_EPS_POS = 0.05;
const LIFT_EPS_VEL = 0.5;

// Ballistic launch bounce constants (normalized to iconSize = 1.0).
// First hop peaks near 0.44 * iconSize, second hop rebounds ~0.18 * iconSize
// with natural gravity and a subtle ±3.5% elastic landing squash.
const LAUNCH_GRAVITY = 28.0; // icon-heights / s^2
const LAUNCH_INITIAL_VY = 4.95; // icon-heights / s -> apex = v^2 / (2g) ≈ 0.437
const LAUNCH_REBOUND_RESTITUTION = 0.62;
const LAUNCH_MIN_REBOUND_VY = 2.0;
const LAUNCH_MAX_IMPULSE_VY = 5.6;
const SQUASH_SPRING_MS = 120;
const SQUASH_EPS_POS = 0.0005;
const SQUASH_EPS_VEL = 0.005;

/**
 * @typedef {import('./stripSprings.js').SpringState} SpringState
 */

/**
 * @typedef {object} IconHoverSpringState
 * @property {SpringState} scale scale spring (centered at 1.0)
 * @property {SpringState} lift lift offset spring in px (centered at 0)
 */

/**
 * @typedef {object} LaunchBounceState
 * @property {number} height normalized lift height (>= 0, in multiples of iconSize)
 * @property {number} vy upward velocity (in iconSizes / s)
 * @property {number} bouncesRemaining remaining rebounds after touchdown
 * @property {SpringState} squash horizontal/vertical squash deformation (0 = neutral)
 * @property {boolean} active true while flight or squash is still settling
 */

/**
 * Create a resting icon hover/press spring state.
 *
 * @returns {IconHoverSpringState}
 */
export function createIconHoverSpring() {
    return {
        scale: createSpring(1),
        lift: createSpring(0),
    };
}

/**
 * Resolve resting/hovered/pressed targets for a dock icon.
 *
 * @param {object} params pointer state
 * @param {boolean} params.hovered pointer over icon (false when magnification handles hover)
 * @param {boolean} params.pressed pointer button pressed on icon
 * @returns {{scale: number, lift: number}}
 */
export function iconSpringTargets({hovered, pressed}) {
    if (pressed)
        return {scale: ICON_PRESS_SCALE, lift: 0};
    if (hovered)
        return {scale: ICON_HOVER_SCALE, lift: ICON_HOVER_LIFT};
    return {scale: 1, lift: 0};
}

/**
 * Advance icon hover/press springs by `dtMs`.
 *
 * @param {IconHoverSpringState} state spring state mutated in place
 * @param {object} params step inputs
 * @param {boolean} params.hovered hover state
 * @param {boolean} params.pressed press state
 * @param {number} params.dtMs frame delta in ms
 * @param {number} [params.durationMs] settling duration in ms (<= 0 snaps)
 * @returns {{scale: number, lift: number, active: boolean}}
 */
export function stepIconHoverSpring(
    state,
    {hovered, pressed, dtMs, durationMs = ICON_SPRING_DURATION_MS}
) {
    const target = iconSpringTargets({hovered, pressed});
    const scaleActive = stepSpring(
        state.scale, target.scale, durationMs, dtMs, SCALE_EPS_POS, SCALE_EPS_VEL
    );
    const liftActive = stepSpring(
        state.lift, target.lift, durationMs, dtMs, LIFT_EPS_POS, LIFT_EPS_VEL
    );
    return {
        scale: state.scale.value,
        lift: state.lift.value,
        active: scaleActive || liftActive,
    };
}

/**
 * Check whether an icon hover spring needs another frame.
 *
 * @param {IconHoverSpringState} state spring state
 * @param {object} params target flags
 * @param {boolean} params.hovered hover flag
 * @param {boolean} params.pressed press flag
 * @returns {boolean}
 */
export function iconHoverSpringNeedsFrame(state, {hovered, pressed}) {
    const target = iconSpringTargets({hovered, pressed});
    return !isSpringSettled(state.scale, target.scale, SCALE_EPS_POS, SCALE_EPS_VEL) ||
        !isSpringSettled(state.lift, target.lift, LIFT_EPS_POS, LIFT_EPS_VEL);
}

/**
 * Create a resting ballistic launch bounce state.
 *
 * @returns {LaunchBounceState}
 */
export function createLaunchBounceState() {
    return {
        height: 0,
        vy: 0,
        bouncesRemaining: 0,
        squash: createSpring(0),
        active: false,
    };
}

/**
 * Trigger or reinforce a ballistic launch bounce. Calling while already
 * airborne adds upward impulse smoothly from the current height instead of
 * snapping or freezing velocity.
 *
 * @param {LaunchBounceState} state bounce state mutated in place
 */
export function triggerLaunchBounce(state) {
    state.vy = Math.min(LAUNCH_MAX_IMPULSE_VY, Math.max(state.vy, 0) * 0.35 + LAUNCH_INITIAL_VY);
    state.bouncesRemaining = 1;
    // Slight anticipation stretch along the jump axis on launch takeoff.
    state.squash.velocity = -0.32;
    state.active = true;
}

/**
 * Reset a launch bounce immediately to rest.
 *
 * @param {LaunchBounceState} state bounce state mutated in place
 */
export function resetLaunchBounce(state) {
    state.height = 0;
    state.vy = 0;
    state.bouncesRemaining = 0;
    snapSpring(state.squash, 0);
    state.active = false;
}

/**
 * Advance the ballistic launch bounce by `dtMs` milliseconds.
 *
 * Returns normalized `height` (multiply by `iconSize * liftVector`) and
 * subtle volume-preserving `scaleX` / `scaleY` (along across/lift axes).
 *
 * @param {LaunchBounceState} state bounce state mutated in place
 * @param {number} dtMs elapsed frame time in ms
 * @returns {{height: number, scaleAcross: number, scaleLift: number, active: boolean}}
 */
export function stepLaunchBounce(state, dtMs) {
    if (!state.active) {
        return {
            height: 0,
            scaleAcross: 1,
            scaleLift: 1,
            active: false,
        };
    }

    const dt = Math.min(Math.max(dtMs, 0), 100) / 1000;
    const airborne = state.height > 0 || state.vy > 0;

    if (airborne && dt > 0) {
        const nextHeight = state.height + state.vy * dt - 0.5 * LAUNCH_GRAVITY * dt * dt;
        const nextVy = state.vy - LAUNCH_GRAVITY * dt;

        if (nextHeight <= 0) {
            const impactSpeed = Math.abs(nextVy);
            state.height = 0;
            // Subtle landing squash impulse proportional to impact speed (<= ~3.5%).
            state.squash.velocity += Math.min(0.65, impactSpeed * 0.12);

            const reboundVy = impactSpeed * LAUNCH_REBOUND_RESTITUTION;
            if (state.bouncesRemaining > 0 && reboundVy >= LAUNCH_MIN_REBOUND_VY) {
                state.bouncesRemaining--;
                state.vy = reboundVy;
            } else {
                state.vy = 0;
                state.bouncesRemaining = 0;
            }
        } else {
            state.height = nextHeight;
            state.vy = nextVy;
        }
    }

    const squashActive = stepSpring(
        state.squash, 0, SQUASH_SPRING_MS, dtMs, SQUASH_EPS_POS, SQUASH_EPS_VEL
    );
    const stillAirborne = state.height > 0 || state.vy > 0;
    state.active = stillAirborne || squashActive;

    const s = Math.max(-0.04, Math.min(0.04, state.squash.value));
    if (!state.active) {
        state.height = 0;
        state.vy = 0;
        snapSpring(state.squash, 0);
        return {
            height: 0,
            scaleAcross: 1,
            scaleLift: 1,
            active: false,
        };
    }

    return {
        height: state.height,
        scaleAcross: 1 + s,
        scaleLift: 1 - s,
        active: true,
    };
}

/**
 * Compute one frame of the adaptive icon drop flight arc.
 *
 * The parabolic lift arcs cleanly away from whichever monitor edge the dock
 * sits on (`side`: 0=TOP, 1=RIGHT, 2=BOTTOM, 3=LEFT in St.Side) and scales
 * proportionally with display DPI and flight distance.
 *
 * @param {object} params frame inputs
 * @param {number} params.progress eased progress in [0, 1]
 * @param {number} params.startX start center X
 * @param {number} params.startY start center Y
 * @param {number} params.endX destination center X
 * @param {number} params.endY destination center Y
 * @param {number} params.paintedWidth initial painted sprite width
 * @param {number} params.destWidth destination width
 * @param {boolean} [params.drawer] true when shrinking into a launcher drawer
 * @param {number} [params.side] dock St.Side (0=TOP, 1=RIGHT, 2=BOTTOM, 3=LEFT)
 * @param {number} [params.scaleFactor] display scale factor
 * @returns {{
 *   tx: number,
 *   ty: number,
 *   scale: number,
 *   layerOpacity: number,
 *   dockFade: number,
 * }}
 */
export function planDropArcFrame({
    progress,
    startX,
    startY,
    endX,
    endY,
    paintedWidth,
    destWidth,
    drawer = false,
    side = 2,
    scaleFactor = 1,
}) {
    const p = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
    const dx = endX - startX;
    const dy = endY - startY;
    const dist = Math.hypot(dx, dy);
    const dpi = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;

    // Proportional arc height: matches a crisp 6px lift for short hops and
    // scales gracefully with flight distance and display DPI.
    const arcAmp = drawer
        ? 6 * dpi
        : Math.min(14 * dpi, Math.max(6 * dpi, dist * 0.035));
    const arc = arcAmp * Math.sin(Math.PI * p);

    // Direction away from dock edge (St.Side: TOP=0, RIGHT=1, BOTTOM=2, LEFT=3).
    let liftX = 0;
    let liftY = -1;
    if (!drawer) {
        if (side === 0) {
            liftX = 0;
            liftY = 1;
        } else if (side === 1) {
            liftX = -1;
            liftY = 0;
        } else if (side === 3) {
            liftX = 1;
            liftY = 0;
        }
    }

    const safePainted = paintedWidth > 0 ? paintedWidth : 1;
    const endScale = drawer ? 0.2 : destWidth / safePainted;
    const scale = 1 + (endScale - 1) * p;
    const dockFade = drawer ? p * p : Math.min(1, Math.max(0, (p - 0.85) / 0.15));

    return {
        tx: (dx * p + liftX * arc) || 0,
        ty: (dy * p + liftY * arc) || 0,
        scale,
        layerOpacity: Math.round(255 * (1 - dockFade)) || 0,
        dockFade,
    };
}
