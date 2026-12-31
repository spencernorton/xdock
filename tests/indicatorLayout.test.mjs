import assert from 'node:assert/strict';
import test from 'node:test';

import {
    computeDotGeometry,
    computeProgressBarGeometry
} from '../indicatorLayout.js';

test('the running dot is centered at the bottom edge in a tight paint band', () => {
    const dot = computeDotGeometry(60, 60, 1);
    assert.equal(dot.cx, 30);
    assert.equal(dot.cy + dot.radius + 0.5, 60);
    assert.ok(dot.bandTop > 40 && dot.bandBottom === 60, 'tight GPU paint band covers only indicator edge');
});

test('computeProgressBarGeometry handles LTR, RTL, and progress clamping', () => {
    const ltr = computeProgressBarGeometry({
        width: 64, height: 64, iconSize: 48, scaleFactor: 1, progress: 0.5, rtl: false,
    });
    const rtl = computeProgressBarGeometry({
        width: 64, height: 64, iconSize: 48, scaleFactor: 1, progress: 0.5, rtl: true,
    });
    assert.ok(ltr.track.width > 0 && ltr.track.height > 0);
    assert.equal(ltr.bar.width, rtl.bar.width);
    assert.ok(rtl.bar.x > ltr.bar.x, 'RTL progress bar aligns to right end of track');

    const full = computeProgressBarGeometry({
        width: 64, height: 64, iconSize: 48, scaleFactor: 1, progress: 2.0, rtl: false,
    });
    assert.ok(full.bar.width <= full.track.width, 'progress clamps cleanly to 1.0');
});
