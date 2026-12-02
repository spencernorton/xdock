import assert from 'node:assert/strict';
import test from 'node:test';

import {
    RunningIndicatorStyle,
    computeIndicatorShapes,
    computeProgressBarGeometry,
    extractDominantColorFromPixels,
    styleDependsOnFocus
} from '../indicatorLayout.js';

test('computeIndicatorShapes covers all 9 custom running indicator styles accurately', () => {
    const base = {width: 60, height: 60, borderWidth: 1};

    // DOT (single centered circle)
    const dot = computeIndicatorShapes({...base, style: RunningIndicatorStyle.DOT, windowsCount: 3});
    assert.equal(dot.shapes.length, 1);
    assert.equal(dot.shapes[0].cx, 30);
    assert.equal(dot.shapes[0].radius, dot.shapes[0].halfW);
    assert.ok(dot.bandTop > 40 && dot.bandBottom === 60, 'tight GPU paint band covers only indicator edge');

    // DOTS (1..4 centered circles, capped at 4)
    const dots = computeIndicatorShapes({...base, style: RunningIndicatorStyle.DOTS, windowsCount: 6});
    assert.equal(dots.shapes.length, 4);
    assert.ok(Math.abs((dots.shapes[0].cx + dots.shapes[3].cx) / 2 - 30) < 0.001, 'dots centered symmetrically');

    // SQUARES, DASHES, SEGMENTED, SOLID, CILIORA
    for (const [style, expectedCount] of [
        [RunningIndicatorStyle.SQUARES, 3],
        [RunningIndicatorStyle.DASHES, 3],
        [RunningIndicatorStyle.SEGMENTED, 3],
        [RunningIndicatorStyle.SOLID, 1],
        [RunningIndicatorStyle.CILIORA, 3],
    ]) {
        const res = computeIndicatorShapes({...base, style, windowsCount: 3});
        assert.equal(res.shapes.length, expectedCount, `style ${style} shape count`);
        assert.ok(res.shapes.every(s => s.halfW > 0 && s.halfH > 0));
    }

    // METRO (focus-dependent 3-segment unstroked bar for n > 1)
    const metroUnfocused = computeIndicatorShapes({
        ...base, style: RunningIndicatorStyle.METRO, windowsCount: 2, focused: false,
    });
    const metroFocused = computeIndicatorShapes({
        ...base, style: RunningIndicatorStyle.METRO, windowsCount: 2, focused: true,
    });
    assert.equal(metroUnfocused.borderWidth, 0);
    assert.equal(metroUnfocused.shapes.length, 3);
    assert.equal(metroUnfocused.shapes[1].shade, -0.7);
    assert.equal(metroUnfocused.shapes[2].shade, -0.3);
    assert.ok(metroFocused.shapes[2].halfW < metroUnfocused.shapes[2].halfW,
        'focused Metro indicator narrows darkened tail segment');

    // BINARY (4-bit representation: 5 = 0101 -> [rect, circle, rect, circle])
    const bin = computeIndicatorShapes({...base, style: RunningIndicatorStyle.BINARY, windowsCount: 5});
    assert.equal(bin.shapes.length, 4);
    assert.equal(bin.shapes[0].radius, 0);
    assert.ok(bin.shapes[1].radius > 0);
    assert.equal(bin.shapes[2].radius, 0);
    assert.ok(bin.shapes[3].radius > 0);
});

test('styleDependsOnFocus isolates Metro so other styles skip focus repaints', () => {
    assert.equal(styleDependsOnFocus(RunningIndicatorStyle.METRO), true);
    for (const style of [
        RunningIndicatorStyle.DEFAULT,
        RunningIndicatorStyle.DOTS,
        RunningIndicatorStyle.SQUARES,
        RunningIndicatorStyle.DASHES,
        RunningIndicatorStyle.SEGMENTED,
        RunningIndicatorStyle.SOLID,
        RunningIndicatorStyle.CILIORA,
        RunningIndicatorStyle.BINARY,
        RunningIndicatorStyle.DOT,
    ])
        assert.equal(styleDependsOnFocus(style), false);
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

test('extractDominantColorFromPixels handles 4-channel RGBA, 3-channel RGB, and padded rowstride', () => {
    // 4-channel saturated blue icon
    const rgba = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = 20;
        rgba[i + 1] = 100;
        rgba[i + 2] = 240;
        rgba[i + 3] = 255;
    }
    const bluePalette = extractDominantColorFromPixels({pixels: rgba, width: 16, height: 16, nChannels: 4});
    assert.ok(bluePalette && /^#[0-9a-f]{6}$/.test(bluePalette.original));

    // 3-channel RGB saturated red icon with extra 2-byte rowstride padding per row
    const width = 10;
    const height = 10;
    const rowstride = width * 3 + 2;
    const rgb = new Uint8Array(height * rowstride);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const off = y * rowstride + x * 3;
            rgb[off] = 240;
            rgb[off + 1] = 30;
            rgb[off + 2] = 30;
        }
    }
    const redPalette = extractDominantColorFromPixels({pixels: rgb, width, height, nChannels: 3, rowstride});
    assert.ok(redPalette && /^#[0-9a-f]{6}$/.test(redPalette.original));
    // Red channel must dominate blue channel in the extracted hex color.
    const redR = parseInt(redPalette.original.slice(1, 3), 16);
    const redB = parseInt(redPalette.original.slice(5, 7), 16);
    assert.ok(redR > redB + 80, `expected red dominance, got ${redPalette.original}`);
});
