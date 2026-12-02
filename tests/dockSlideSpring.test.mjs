import assert from 'node:assert/strict';
import test from 'node:test';

import {DockSlideSpring} from '../dockSlideSpring.js';

test('DockSlideSpring reveals and hides monotonically without overshoot and stops at rest', () => {
    const spring = new DockSlideSpring(0);
    assert.equal(spring.value, 0);
    assert.equal(spring.active, false);

    assert.equal(spring.animateTo(1, 200), true);
    let prev = 0;
    let steps = 0;
    while (spring.active && steps < 120) {
        const {value} = spring.step(16);
        assert.ok(value >= prev && value <= 1, `monotonic reveal: ${prev} -> ${value}`);
        prev = value;
        steps++;
    }
    assert.equal(spring.active, false, 'reveal settles cleanly');
    assert.equal(spring.value, 1);
    assert.equal(spring.velocity, 0);

    // Hide back to 0.
    assert.equal(spring.animateTo(0, 200), true);
    prev = 1;
    steps = 0;
    while (spring.active && steps < 120) {
        const {value} = spring.step(16);
        assert.ok(value <= prev && value >= 0, `monotonic hide: ${prev} -> ${value}`);
        prev = value;
        steps++;
    }
    assert.equal(spring.active, false, 'hide settles cleanly');
    assert.equal(spring.value, 0);
    assert.equal(spring.velocity, 0);
});

test('DockSlideSpring preserves C1 velocity continuity across mid-flight reversals and clamps walls', () => {
    const spring = new DockSlideSpring(0);
    spring.animateTo(1, 200);
    for (let i = 0; i < 4; i++)
        spring.step(16);

    const posBefore = spring.value;
    const velBefore = spring.velocity;
    assert.ok(posBefore > 0.2 && posBefore < 0.9);
    assert.ok(velBefore > 0);

    // Reverse to HIDDEN mid-reveal: position and velocity stay C^1 continuous.
    assert.equal(spring.animateTo(0, 200), true);
    assert.equal(spring.value, posBefore);
    assert.equal(spring.velocity, velBefore);

    // Next 1ms step must remain smooth (no jump) and always stay inside [0, 1].
    const next = spring.step(1);
    assert.ok(Math.abs(next.value - posBefore) < 0.02);
    assert.ok(next.value >= 0 && next.value <= 1);

    // Rapidly reverse near wall (value near 1 with high outward velocity) -> clamped to [0, 1].
    spring.snap(0.99);
    spring.animateTo(1, 200);
    spring._spring.velocity = 25;
    const clamped = spring.step(16);
    assert.ok(clamped.value <= 1 && clamped.value >= 0, 'wall clamp prevents out-of-range slide-x');
});

test('DockSlideSpring snaps on reduced motion and halts cleanly on stop()', () => {
    const spring = new DockSlideSpring(0);
    assert.equal(spring.animateTo(1, 0), false);
    assert.equal(spring.value, 1);
    assert.equal(spring.active, false);

    assert.equal(spring.animateTo(0, 200), true);
    spring.step(32);
    const paused = spring.value;
    assert.ok(paused > 0 && paused < 1);
    spring.stop();
    assert.equal(spring.active, false);
    assert.equal(spring.value, paused);
    assert.equal(spring.velocity, 0);
    assert.deepEqual(spring.step(16), {value: paused, active: false});
});
