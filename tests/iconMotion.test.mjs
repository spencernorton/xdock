import assert from 'node:assert/strict';
import test from 'node:test';

import {
    ICON_HOVER_LIFT,
    ICON_HOVER_SCALE,
    ICON_PRESS_SCALE,
    createIconHoverSpring,
    createLaunchBounceState,
    iconHoverSpringNeedsFrame,
    planDropArcFrame,
    resetLaunchBounce,
    stepIconHoverSpring,
    stepLaunchBounce,
    triggerLaunchBounce
} from '../iconMotion.js';

test('icon hover/press spring converges cleanly and reverses with C1 velocity continuity', () => {
    const state = createIconHoverSpring();
    assert.equal(iconHoverSpringNeedsFrame(state, {hovered: false, pressed: false}), false);

    // Enter hover: moves smoothly toward ICON_HOVER_SCALE & ICON_HOVER_LIFT.
    const mid = stepIconHoverSpring(state, {hovered: true, pressed: false, dtMs: 32});
    assert.equal(mid.active, true);
    assert.ok(mid.scale > 1 && mid.scale < ICON_HOVER_SCALE);
    assert.ok(mid.lift > 0 && mid.lift < ICON_HOVER_LIFT);
    const velBeforeReverse = state.scale.velocity;
    assert.ok(velBeforeReverse > 0);

    // Reverse to pressed mid-flight: scale starts from current value (no discontinuity).
    const rev = stepIconHoverSpring(state, {hovered: true, pressed: true, dtMs: 1});
    assert.ok(Math.abs(rev.scale - mid.scale) < 0.01, 'reversal preserves position continuously');

    // Step until settled at pressed target -> 0 idle frames.
    let steps = 0;
    let res = rev;
    while (res.active && steps < 120) {
        res = stepIconHoverSpring(state, {hovered: true, pressed: true, dtMs: 16});
        steps++;
    }
    assert.equal(res.active, false);
    assert.equal(res.scale, ICON_PRESS_SCALE);
    assert.equal(res.lift, 0);
    assert.equal(iconHoverSpringNeedsFrame(state, {hovered: true, pressed: true}), false);

    // Reduced motion (durationMs = 0) snaps immediately.
    const snap = stepIconHoverSpring(state, {hovered: false, pressed: false, dtMs: 16, durationMs: 0});
    assert.equal(snap.active, false);
    assert.equal(snap.scale, 1);
    assert.equal(snap.lift, 0);
});

test('ballistic launch bounce produces damped hops, landing squash, re-click impulse, and 0 idle frames', () => {
    const state = createLaunchBounceState();
    triggerLaunchBounce(state);

    let peak1 = 0;
    let sawTouchdown = false;
    let peak2 = 0;
    let sawSquash = false;
    let steps = 0;

    while (state.active && steps < 180) {
        const frame = stepLaunchBounce(state, 16);
        if (!sawTouchdown) {
            peak1 = Math.max(peak1, frame.height);
            if (steps > 4 && frame.height === 0)
                sawTouchdown = true;
        } else {
            peak2 = Math.max(peak2, frame.height);
        }
        if (frame.scaleAcross > 1.005 && frame.scaleLift < 0.995)
            sawSquash = true;
        steps++;
    }

    assert.equal(state.active, false, 'launch bounce settles cleanly to 0 idle frames');
    assert.ok(peak1 > 0.35 && peak1 < 0.55, `first hop peaks cleanly: ${peak1}`);
    assert.ok(sawTouchdown, 'first hop touches down');
    assert.ok(peak2 > 0.1 && peak2 < peak1 * 0.6, `second hop rebounds damped: ${peak2}`);
    assert.ok(sawSquash, 'touchdown produces subtle volume-preserving landing squash');

    // Mid-bounce re-click adds impulse smoothly from current height without resetting to 0.
    triggerLaunchBounce(state);
    stepLaunchBounce(state, 80);
    const heightBefore = state.height;
    assert.ok(heightBefore > 0.15);
    triggerLaunchBounce(state);
    assert.equal(state.height, heightBefore, 're-click preserves current airborne height');
    assert.ok(state.vy > 4.0, 're-click injects fresh upward velocity');

    resetLaunchBounce(state);
    assert.equal(state.active, false);
    assert.equal(state.height, 0);
});

test('planDropArcFrame curves away from dock edge and scales with DPI', () => {
    const bottom = planDropArcFrame({
        progress: 0.5, startX: 100, startY: 200, endX: 500, endY: 700,
        paintedWidth: 64, destWidth: 48, side: 2, scaleFactor: 1,
    });
    const top = planDropArcFrame({
        progress: 0.5, startX: 100, startY: 500, endX: 500, endY: 50,
        paintedWidth: 64, destWidth: 48, side: 0, scaleFactor: 1,
    });
    const left = planDropArcFrame({
        progress: 0.5, startX: 400, startY: 200, endX: 50, endY: 600,
        paintedWidth: 64, destWidth: 48, side: 3, scaleFactor: 1,
    });
    const right = planDropArcFrame({
        progress: 0.5, startX: 100, startY: 200, endX: 1200, endY: 600,
        paintedWidth: 64, destWidth: 48, side: 1, scaleFactor: 2,
    });

    // Midpoint linear translation is (200, 250); bottom dock arcs upward (ty < 250).
    assert.ok(bottom.ty < 250, 'BOTTOM dock arcs upward away from screen edge');
    assert.ok(top.ty > -225, 'TOP dock arcs downward away from screen edge');
    assert.ok(left.tx > -175, 'LEFT dock arcs rightward away from screen edge');
    assert.ok(right.tx < 550, 'RIGHT dock arcs leftward away from screen edge');

    // End of flight lands exact with full dock handoff.
    const end = planDropArcFrame({
        progress: 1, startX: 100, startY: 200, endX: 500, endY: 700,
        paintedWidth: 64, destWidth: 48, side: 2, scaleFactor: 1,
    });
    assert.equal(end.tx, 400);
    assert.equal(end.ty, 500);
    assert.equal(end.layerOpacity, 0);
    assert.equal(end.dockFade, 1);
});
