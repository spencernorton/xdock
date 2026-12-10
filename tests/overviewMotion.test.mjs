import assert from 'node:assert/strict';
import test from 'node:test';

import {lateFrameHolder} from '../motion.js';

const play = (frameMs, deltas) => {
    const hold = lateFrameHolder(frameMs);
    let shown = 0;
    return deltas.map(delta => {
        const next = hold(shown + delta);
        const step = next - shown;
        shown = next;
        return step;
    });
};

test('on-time frames keep their own pace at 60 and 120 Hz', () => {
    const at120 = [0, 8, 9, 8, 8, 9, 8, 8];
    const at60 = [0, 16, 17, 17, 16, 17];
    assert.deepEqual(play(1000 / 120, at120), at120);
    assert.deepEqual(play(1000 / 60, at60), at60);
});

test('the slow first frame does not skip part of the zoom', () => {
    assert.deepEqual(play(1000 / 120, [0, 28, 15, 8]), [0, 9, 9, 8]);
    assert.deepEqual(play(1000 / 60, [0, 40, 17]), [0, 17, 17]);
});

test('later, one missed refresh keeps time and a stall does not jump', () => {
    const settled = [0, 8, 8, 8, 8];
    assert.deepEqual(play(1000 / 120, [...settled, 17]), [...settled, 17]);
    assert.deepEqual(play(1000 / 120, [...settled, 45]), [...settled, 9]);
});

test('a machine that cannot keep up still finishes', () => {
    const steps = play(1000 / 120, Array(20).fill(50));
    assert.equal(steps.filter(step => step === 9).length, 2);
    assert.ok(steps.slice(3).every(step => step === 50));
    assert.deepEqual(play(1000 / 120, [0, 400]), [0, 400]);
});
