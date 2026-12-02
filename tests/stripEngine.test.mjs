import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createSpring,
    isSpringSettled,
    snapSpring,
    stepSpring
} from '../stripSprings.js';
import {
    computeStripLayout,
    hitTestStrip,
    resolveDropIndex
} from '../stripLayout.js';
import {
    SlotKind,
    StripStore
} from '../stripStore.js';

function makeApps(count, size = 60) {
    return Array.from({length: count}, (_, i) => ({
        id: `app:test-${i}.desktop`,
        kind: SlotKind.APP,
        favorite: true,
        magnifiable: true,
        restSize: size,
    }));
}

test('critically-damped spring converges monotonically without overshoot at 60Hz, 144Hz, and 100ms spikes', () => {
    for (const dtMs of [1000 / 144, 1000 / 60, 100]) {
        const s = createSpring(0);
        let prev = 0;
        let steps = 0;
        while (stepSpring(s, 1, 125, dtMs) && steps < 500) {
            assert.ok(s.value >= prev - 1e-9, `monotonic increase at dt=${dtMs}`);
            assert.ok(s.value <= 1 + 1e-9, `no overshoot at dt=${dtMs}, got ${s.value}`);
            prev = s.value;
            steps++;
        }
        assert.equal(s.value, 1);
        assert.equal(s.velocity, 0);
        assert.equal(isSpringSettled(s, 1), true);
        assert.ok(steps < 500, `must settle cleanly at dt=${dtMs}`);
    }
});

test('spring preserves velocity continuously on mid-flight reversal and snaps on reduced motion', () => {
    const s = createSpring(0);
    for (let i = 0; i < 4; i++)
        stepSpring(s, 100, 200, 16);
    const vBefore = s.velocity;
    assert.ok(vBefore > 0, 'moving positively before reversal');

    // Reverse target mid-flight: velocity must slow smoothly rather than jumping discontinuously.
    stepSpring(s, 0, 200, 8);
    assert.ok(s.velocity < vBefore, 'velocity decelerates towards reversed target');

    // Reduced motion (duration 0) snaps immediately.
    const active = stepSpring(s, 42, 0, 16);
    assert.equal(active, false);
    assert.equal(s.value, 42);
    assert.equal(s.velocity, 0);
    snapSpring(s, 0);
    assert.equal(s.value, 0);
});

test('computeStripLayout computes exact magnification, headroom cap, RTL order, and hit-test', () => {
    const slots = makeApps(6, 60).map(d => ({...d, presence: 1, removing: false}));
    const layout = computeStripLayout({
        slots,
        spacing: 4,
        rtl: false,
        anchor: 0.5,
        maxTotal: Infinity,
        pointer: {axis: 158, influence: 1},
        magnify: {enabled: true, maxScale: 1.6, rangeFactor: 2.5},
    });

    assert.equal(layout.restTotal, 6 * 60 + 5 * 4);
    assert.ok(layout.growth > 40, 'magnification widens the strip');
    assert.ok(Math.abs(layout.items[2].scale - 1.6) < 0.01, 'center icon hits peak scale');
    assert.ok(layout.items[1].scale > 1.1 && layout.items[1].scale < 1.6);
    assert.ok(layout.items[5].scale === 1, 'far icon stays at rest');
    assert.ok(Math.abs(layout.startOffset + layout.growth / 2) < 1e-9, 'centered anchor');

    // Hit-test finds the magnified icon cleanly.
    const hit = hitTestStrip(layout, layout.items[2].center);
    assert.equal(hit?.id, 'app:test-2.desktop');

    // Headroom cap prevents overflowing maxTotal.
    const capped = computeStripLayout({
        slots,
        spacing: 4,
        maxTotal: layout.restTotal + 20,
        pointer: {axis: 158, influence: 1},
        magnify: {enabled: true, maxScale: 1.6, rangeFactor: 2.5},
    });
    assert.ok(capped.liveTotal <= layout.restTotal + 20 + 1e-6);

    // RTL reverses visual order cleanly.
    const rtlLayout = computeStripLayout({slots, spacing: 4, rtl: true});
    assert.deepEqual(rtlLayout.visualOrder, [5, 4, 3, 2, 1, 0]);
    assert.ok(rtlLayout.items[5].x < rtlLayout.items[0].x);
});

test('resolveDropIndex handles LTR, RTL, external drops, and self-reorder no-ops', () => {
    const slots = makeApps(4, 60).map(d => ({...d, presence: 1, removing: false}));

    // External drop at start, middle, end (LTR)
    assert.equal(resolveDropIndex({slots, pointerAxis: 10, spacing: 4, rtl: false}), 0);
    assert.equal(resolveDropIndex({slots, pointerAxis: 100, spacing: 4, rtl: false}), 2);
    assert.equal(resolveDropIndex({slots, pointerAxis: 240, spacing: 4, rtl: false}), 4);

    // Self-reorder directly before or after index 1 returns -1
    assert.equal(resolveDropIndex({slots, pointerAxis: 45, spacing: 4, draggedFavIndex: 1}), -1);
    assert.equal(resolveDropIndex({slots, pointerAxis: 100, spacing: 4, draggedFavIndex: 1}), -1);
    // Moving index 1 past index 2 returns 3
    assert.equal(resolveDropIndex({slots, pointerAxis: 170, spacing: 4, draggedFavIndex: 1}), 3);

    // RTL reverses logical index cleanly
    assert.equal(resolveDropIndex({slots, pointerAxis: 10, spacing: 4, rtl: true}), 4);
    assert.equal(resolveDropIndex({slots, pointerAxis: 240, spacing: 4, rtl: true}), 0);
});

test('StripStore atomic drop handoff eliminates bulge and ghost gaps on launcher drop', () => {
    const store = new StripStore();
    const initial = makeApps(6, 60);
    store.reconcileSlots(initial, {animate: false});

    // Hover dock and settle magnification.
    store.setPointer(true, 158);
    for (let i = 0; i < 60; i++)
        store.step({dtMs: 16, magnifyDurationMs: 125, slotDurationMs: 200});
    assert.equal(store.influence.value, 1);

    // Start external drag from launcher -> magnification resets & freezes.
    store.beginDrag({appId: 'new-app.desktop', sourceFavIndex: -1, isExternal: true});
    assert.equal(store.drag.kind, 'dragging');
    assert.equal(store.influence.value, 0);
    assert.equal(store.holds.has('drag'), true);

    // Hover over slot 2 -> virtual drop gap springs open to 60px.
    const idx = store.updateDragHover({pointerAxis: 150, spacing: 4, rtl: false, gapWidth: 60});
    assert.equal(idx, 2);
    for (let i = 0; i < 60; i++)
        store.step({dtMs: 16, magnifyDurationMs: 125, slotDurationMs: 200});
    const layoutBeforeDrop = store.computeLayout({spacing: 4});
    assert.equal(layoutBeforeDrop.dropGapRect.index, 2);
    assert.equal(Math.round(layoutBeforeDrop.dropGapRect.width), 60);
    const widthWithGap = layoutBeforeDrop.restTotal;

    // Commit drop + reconcile new favorite -> atomic handoff with 0px width jump!
    const committed = store.commitDrop('new-app.desktop');
    assert.equal(committed.accepted, true);
    assert.equal(committed.insertIndex, 2);
    store.endDrag({cancelled: false});

    const updated = [...initial];
    updated.splice(2, 0, {
        id: 'app:new-app.desktop',
        kind: SlotKind.APP,
        favorite: true,
        magnifiable: true,
        restSize: 60,
    });
    store.reconcileSlots(updated, {animate: true});

    const layoutAfterDrop = store.computeLayout({spacing: 4});
    assert.equal(layoutAfterDrop.dropGapRect.width, 0, 'virtual gap atomically consumed');
    assert.equal(layoutAfterDrop.restTotal, widthWithGap,
        'total row width stays identical across drop handoff (0px bulge)');

    // Finish landing and let magnification resume -> clean uniform spacing.
    store.finishLanding();
    store.setPointer(true, layoutAfterDrop.items[2].restCenter);
    let steps = 0;
    while (store.step({dtMs: 16, magnifyDurationMs: 125, slotDurationMs: 200}).active && steps < 200)
        steps++;
    assert.equal(store.needsFrame(), false, 'settles cleanly to 0 idle frames');
    const magLayout = store.computeLayout({
        spacing: 4,
        magnifyEnabled: true,
        maxScale: 1.6,
        rangeFactor: 2.5,
    });
    assert.ok(Math.abs(magLayout.items[2].scale - 1.6) < 0.01, 'dropped icon magnifies cleanly');
    for (let i = 1; i < magLayout.items.length; i++) {
        assert.ok(magLayout.items[i].center > magLayout.items[i - 1].center,
            'monotonic slot centers after drop');
    }
});

test('cancelled drag holds magnification until virtual gap closes completely', () => {
    const store = new StripStore();
    store.reconcileSlots(makeApps(6, 60), {animate: false});
    store.beginDrag({appId: 'new-app.desktop', sourceFavIndex: -1, isExternal: true});
    store.updateDragHover({pointerAxis: 200, spacing: 4, rtl: false, gapWidth: 60, animate: false});
    assert.equal(store.dropGapWidth.value, 60);

    // Cancel drag while pointer re-enters dock immediately.
    store.endDrag({cancelled: true, animate: true});
    store.setPointer(true, 200);
    assert.equal(store.drag.kind, 'settling');
    assert.equal(store.holds.has('drag'), true, 'drag hold stays active while gap closes');

    // Mid-close: influence must remain 0 until gap closes.
    store.step({dtMs: 32, magnifyDurationMs: 125, slotDurationMs: 200});
    assert.equal(store.influence.value, 0, 'magnification waits while gap closes');

    // Step until settled: drag returns to idle, hold releases, magnification resumes cleanly.
    for (let i = 0; i < 120; i++)
        store.step({dtMs: 16, magnifyDurationMs: 125, slotDurationMs: 200});
    assert.equal(store.drag.kind, 'idle');
    assert.equal(store.dropGapWidth.value, 0);
    assert.equal(store.holds.size, 0);
    assert.equal(store.influence.value, 1);
    assert.equal(store.needsFrame(), false);
});

test('pluggable SlotProvider integrates custom slots seamlessly into layout and magnification', () => {
    const store = new StripStore();
    store.registerSlotProvider({
        id: 'test-folder-stack',
        section: 'end',
        getSlots: () => [{
            id: 'custom:downloads-stack',
            kind: SlotKind.CUSTOM,
            favorite: false,
            magnifiable: true,
            restSize: 60,
            meta: {folder: 'Downloads'},
        }],
    });

    const desired = [
        ...makeApps(3, 60),
        {id: 'sep:main', kind: SlotKind.SEPARATOR, favorite: false, magnifiable: false, restSize: 5},
        ...store.getProviderSlots('end'),
    ];
    store.reconcileSlots(desired, {animate: false});
    store.setPointer(true, 220);
    for (let i = 0; i < 60; i++)
        store.step({dtMs: 16, magnifyDurationMs: 125, slotDurationMs: 200});

    const layout = store.computeLayout({
        spacing: 4,
        magnifyEnabled: true,
        maxScale: 1.6,
        rangeFactor: 2.5,
    });
    const customItem = layout.items.find(i => i.id === 'custom:downloads-stack');
    const sepItem = layout.items.find(i => i.id === 'sep:main');
    assert.ok(customItem && customItem.scale > 1.3, 'custom slot magnifies automatically');
    assert.equal(sepItem?.scale, 1, 'separator stays unmagnified');
});

test('CSS margins stay constant during magnification while only content size scales', () => {
    const slots = [
        {id: 'a0', kind: SlotKind.APP, favorite: true, magnifiable: true, restSize: 60, marginStart: 0, marginEnd: 2, presence: 1},
        {id: 'a1', kind: SlotKind.APP, favorite: true, magnifiable: true, restSize: 60, marginStart: 2, marginEnd: 2, presence: 1},
        {id: 'a2', kind: SlotKind.APP, favorite: true, magnifiable: true, restSize: 60, marginStart: 2, marginEnd: 0, presence: 1},
    ];
    const rest = computeStripLayout({slots, spacing: 0, magnify: {enabled: false}});
    // 60 + 2 + 2 + 60 + 2 + 2 + 60 = 188
    assert.equal(rest.restTotal, 188);
    assert.equal(rest.pitch, 64);

    const mag = computeStripLayout({
        slots,
        spacing: 0,
        pointer: {axis: rest.items[1].restCenter, influence: 1},
        magnify: {enabled: true, maxScale: 1.6, rangeFactor: 2.5},
    });
    // Middle icon content scales 60 -> 96 (not 64 -> 102.4); margins remain 2 + 2.
    assert.ok(Math.abs(mag.items[1].allocSize - 96) < 0.01);
    assert.equal(mag.items[1].marginStart, 2);
    assert.equal(mag.items[1].marginEnd, 2);
    // Exact gap between item 0 content end and item 1 content start is marginEnd(2) + marginStart(2) = 4px.
    const interSlotGap = mag.items[1].x - (mag.items[0].x + mag.items[0].allocSize);
    assert.ok(Math.abs(interSlotGap - 4) < 0.001, `expected 4px unscaled margin gap, got ${interSlotGap}`);
});
