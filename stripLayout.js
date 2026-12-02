// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

/**
 * Unified 1D closed-form layout, magnification, virtual drop-gap, and analytic
 * hit-testing solver for the dock strip.
 *
 * Computes resting centers, raised-cosine magnification scales (with headroom
 * capping), virtual drag-insertion gaps, and continuous sub-pixel slot rects in
 * one deterministic O(N) pass — zero GNOME Shell or Clutter dependencies.
 */

/**
 * @typedef {object} LayoutSlotInput
 * @property {string} id unique slot identifier
 * @property {string} kind slot kind ('app' | 'separator' | 'location' | 'custom')
 * @property {number} restSize natural resting size along dock axis (px)
 * @property {number} [marginStart] non-scaling start CSS margin (px)
 * @property {number} [marginEnd] non-scaling end CSS margin (px)
 * @property {number | {value: number}} presence animated presence in [0, 1]
 * @property {boolean} magnifiable whether magnification scales this slot
 * @property {boolean} [removing] true if exiting
 * @property {boolean} [favorite] true if in favorites zone
 */

/**
 * @typedef {object} LayoutSlotResult
 * @property {string} id slot id
 * @property {number} logicalIndex index in logical slots array
 * @property {number} visualIndex index in physical visual order
 * @property {number} restStart resting start coordinate along strip (0..restTotal)
 * @property {number} restCenter resting center coordinate along strip
 * @property {number} baseSize resting size * presence
 * @property {number} marginStart scaled-by-presence start margin (px)
 * @property {number} marginEnd scaled-by-presence end margin (px)
 * @property {number} scale computed magnification scale (>= 1)
 * @property {number} x live floating-point start coordinate along strip (0..liveTotal)
 * @property {number} allocSize live floating-point axis size (baseSize * scale)
 * @property {number} center live floating-point center coordinate (x + allocSize / 2)
 * @property {number} offset shift from resting center under anchor alignment
 * @property {number} presence clamped presence in [0, 1]
 */

/**
 * @typedef {object} StripLayoutResult
 * @property {number} restTotal resting length of strip (including active dropGap)
 * @property {number} liveTotal magnified length of strip (restTotal + growth)
 * @property {number} growth total magnification growth (liveTotal - restTotal)
 * @property {number} startOffset anchor-adjusted shift of live strip origin vs rest origin
 * @property {number} pitch reference item pitch used for magnification reach
 * @property {LayoutSlotResult[]} items per-slot results in logical order
 * @property {number[]} visualOrder logical indices in physical axis order
 * @property {{index: number, x: number, width: number}} dropGapRect live drop gap geometry
 */

/**
 * Clamp a scalar into [0, 1].
 *
 * @param {number} value raw number
 * @returns {number}
 */
function clamp01(value) {
    if (!Number.isFinite(value))
        return 0;
    return Math.min(1, Math.max(0, value));
}

/**
 * Compute one complete frame of dock strip geometry.
 *
 * @param {object} [params] solver inputs
 * @param {LayoutSlotInput[]} [params.slots] ordered logical slots
 * @param {number} [params.spacing] CSS spacing between adjacent visible slots (px)
 * @param {boolean} [params.rtl] true when horizontal axis runs right-to-left
 * @param {number} [params.anchor] fixed growth anchor in [0, 1] (0.5 centered)
 * @param {number} [params.maxTotal] maximum allowed total length along axis (px)
 * @param {object} [params.pointer] pointer magnification state
 * @param {number} [params.pointer.axis] pointer coordinate relative to resting strip start
 * @param {number} [params.pointer.influence] eased presence in [0, 1]
 * @param {object} [params.magnify] magnification configuration
 * @param {boolean} [params.magnify.enabled] whether magnification is enabled
 * @param {number} [params.magnify.maxScale] peak scale under pointer
 * @param {number} [params.magnify.rangeFactor] falloff reach in pitches
 * @param {number} [params.magnify.pitch] optional explicit pitch override
 * @param {object} [params.dropGap] virtual drag-insertion gap
 * @param {number} [params.dropGap.index] logical insertion index (< 0 if inactive)
 * @param {number} [params.dropGap.width] animated gap width in px (>= 0)
 * @returns {StripLayoutResult}
 */
export function computeStripLayout({
    slots = [],
    spacing = 0,
    rtl = false,
    anchor = 0.5,
    maxTotal = Infinity,
    pointer = {axis: NaN, influence: 0},
    magnify = {enabled: false, maxScale: 1, rangeFactor: 2.5},
    dropGap = {index: -1, width: 0},
} = {}) {
    const count = slots.length;
    const safeSpacing = Number.isFinite(spacing) && spacing > 0 ? spacing : 0;
    const safeAnchor = clamp01(Number.isFinite(anchor) ? anchor : 0.5);
    const rawGapWidth = dropGap?.width ?? 0;
    const rawGapIndex = dropGap?.index ?? -1;
    const gapWidth = Number.isFinite(rawGapWidth) && rawGapWidth > 0 ? rawGapWidth : 0;
    const gapIndex = gapWidth > 0 && Number.isInteger(rawGapIndex) && rawGapIndex >= 0
        ? Math.min(rawGapIndex, count) : -1;

    const visualOrder = new Array(count);
    for (let v = 0; v < count; v++)
        visualOrder[v] = rtl ? count - 1 - v : v;

    // Step 1: compute resting layout along physical visual axis (including virtual dropGap).
    const baseSizes = new Array(count);
    const presences = new Array(count);
    const restStarts = new Array(count);
    const restCenters = new Array(count);

    // Visual insertion slot boundary: in LTR the gap sits BEFORE logical index `gapIndex`;
    // in RTL logical index `gapIndex` is visually at `count - gapIndex`.
    let visualGapSlot = -1;
    if (gapIndex >= 0)
        visualGapSlot = rtl ? count - gapIndex : gapIndex;

    let cursor = 0;
    let prevPresence = 0;
    let hasPrev = false;
    let dropGapRestX = 0;
    let firstMagCenter = NaN;
    let lastMagCenter = NaN;
    let magCount = 0;
    let firstMagSize = 0;

    for (let v = 0; v <= count; v++) {
        if (v === visualGapSlot) {
            if (hasPrev)
                cursor += prevPresence * safeSpacing;
            dropGapRestX = cursor;
            cursor += gapWidth;
            hasPrev = true;
            prevPresence = 1;
        }
        if (v === count)
            break;

        const idx = visualOrder[v];
        const slot = slots[idx];
        const rawPresence = typeof slot.presence === 'object' && slot.presence !== null
            ? slot.presence.value : slot.presence;
        const presence = clamp01(rawPresence);
        const restSize = Number.isFinite(slot.restSize) && slot.restSize > 0 ? slot.restSize : 0;
        const rawMarginStart = slot.marginStart ?? 0;
        const rawMarginEnd = slot.marginEnd ?? 0;
        const marginStart = Number.isFinite(rawMarginStart) && rawMarginStart > 0
            ? rawMarginStart : 0;
        const marginEnd = Number.isFinite(rawMarginEnd) && rawMarginEnd > 0
            ? rawMarginEnd : 0;
        const baseSize = restSize * presence;

        if (hasPrev && presence > 0)
            cursor += Math.min(prevPresence, presence) * safeSpacing;

        cursor += marginStart * presence;
        presences[idx] = presence;
        baseSizes[idx] = baseSize;
        restStarts[idx] = cursor;
        restCenters[idx] = cursor + baseSize / 2;

        if (slot.magnifiable && presence > 0.001) {
            if (magCount === 0) {
                firstMagCenter = restCenters[idx];
                firstMagSize = restSize + marginStart + marginEnd + safeSpacing;
            }
            lastMagCenter = restCenters[idx];
            magCount++;
        }

        cursor += baseSize + marginEnd * presence;
        if (presence > 0) {
            hasPrev = true;
            prevPresence = presence;
        }
    }

    const restTotal = cursor;

    // Derive reference pitch for magnification falloff reach.
    const rawPitch = magnify?.pitch ?? 0;
    let pitch = Number.isFinite(rawPitch) && rawPitch > 0 ? rawPitch : 0;
    if (!(pitch > 0)) {
        if (magCount > 1 && gapWidth === 0)
            pitch = Math.abs(lastMagCenter - firstMagCenter) / (magCount - 1);
        else
            pitch = firstMagSize;
    }

    // Step 2: raised-cosine magnification scales + headroom cap.
    const scales = new Array(count).fill(1);
    const influence = clamp01(pointer?.influence ?? 0);
    const pointerAxis = pointer?.axis ?? NaN;
    const maxScale = magnify?.maxScale ?? 1;
    const rangeFactor = magnify?.rangeFactor ?? 2.5;
    const limited = Number.isFinite(maxTotal);
    const headroom = limited ? Math.max(0, maxTotal - restTotal) : Infinity;

    let growth = 0;
    if (magnify?.enabled && influence > 0 && Number.isFinite(pointerAxis) &&
        pitch > 0 && maxScale > 1 && rangeFactor > 0 && headroom > 0) {
        const reach = rangeFactor * pitch;
        const peak = (maxScale - 1) * influence;

        for (let i = 0; i < count; i++) {
            const slot = slots[i];
            if (!slot.magnifiable || slot.removing || presences[i] <= 0.001)
                continue;
            const dist = Math.abs(pointerAxis - restCenters[i]) / reach;
            if (dist < 1) {
                const extra = peak * Math.cos(dist * Math.PI / 2) ** 2;
                scales[i] = 1 + extra;
                growth += extra * baseSizes[i];
            }
        }

        if (limited && growth > headroom && growth > 0) {
            const factor = headroom / growth;
            growth = 0;
            for (let i = 0; i < count; i++) {
                if (scales[i] > 1) {
                    const extra = (scales[i] - 1) * factor;
                    scales[i] = 1 + extra;
                    growth += extra * baseSizes[i];
                }
            }
        }
    }

    // Step 3: walk physical visual order to produce continuous live coordinates.
    const liveTotal = restTotal + growth;
    const startOffset = -growth * safeAnchor;
    const items = new Array(count);

    let liveCursor = 0;
    let dropGapLiveX = dropGapRestX;
    hasPrev = false;
    prevPresence = 0;

    for (let v = 0; v <= count; v++) {
        if (v === visualGapSlot) {
            if (hasPrev)
                liveCursor += prevPresence * safeSpacing;
            dropGapLiveX = liveCursor;
            liveCursor += gapWidth;
            hasPrev = true;
            prevPresence = 1;
        }
        if (v === count)
            break;

        const idx = visualOrder[v];
        const slot = slots[idx];
        const presence = presences[idx];
        const baseSize = baseSizes[idx];
        const rawMarginStart = slot.marginStart ?? 0;
        const rawMarginEnd = slot.marginEnd ?? 0;
        const marginStart = Number.isFinite(rawMarginStart) && rawMarginStart > 0
            ? rawMarginStart : 0;
        const marginEnd = Number.isFinite(rawMarginEnd) && rawMarginEnd > 0
            ? rawMarginEnd : 0;
        const scale = scales[idx];
        const allocSize = baseSize * scale;

        if (hasPrev && presence > 0)
            liveCursor += Math.min(prevPresence, presence) * safeSpacing;

        liveCursor += marginStart * presence;
        const x = liveCursor;
        const center = x + allocSize / 2;
        const offset = startOffset + center - restCenters[idx];

        items[idx] = {
            id: slot.id,
            logicalIndex: idx,
            visualIndex: v,
            restStart: restStarts[idx],
            restCenter: restCenters[idx],
            baseSize,
            marginStart: marginStart * presence,
            marginEnd: marginEnd * presence,
            scale,
            x,
            allocSize,
            center,
            offset,
            presence,
        };

        liveCursor += allocSize + marginEnd * presence;
        if (presence > 0) {
            hasPrev = true;
            prevPresence = presence;
        }
    }

    return {
        restTotal,
        liveTotal,
        growth,
        startOffset,
        pitch,
        items,
        visualOrder,
        dropGapRect: {
            index: gapIndex,
            x: dropGapLiveX,
            width: gapWidth,
        },
    };
}

/**
 * Resolve the logical favorite insertion index for a pointer coordinate along
 * the strip axis, supporting horizontal/vertical and LTR/RTL uniformly.
 *
 * Uses the resting centers of favorite slots (excluding any active dropGap)
 * so hovering a gap does not oscillate between adjacent insertion indices.
 *
 * Returns `-1` if the drop would be a no-op self-reorder (`draggedFavIndex`
 * placed right before or right after itself).
 *
 * @param {object} params drop resolution inputs
 * @param {LayoutSlotInput[]} params.slots logical slots
 * @param {number} params.pointerAxis pointer coordinate relative to strip start
 * @param {number} params.spacing inter-item spacing (px)
 * @param {boolean} [params.rtl] true for horizontal RTL
 * @param {number} [params.draggedFavIndex] current favorite index if reordering (-1 for new app)
 * @param {number} [params.dropGapIndex] current active gap index (-1 if none)
 * @param {number} [params.dropGapWidth] current active gap width (px)
 * @returns {number} logical favorite insertion index in [0..favoriteCount], or -1 for self no-op
 */
export function resolveDropIndex({
    slots = [],
    pointerAxis,
    spacing = 0,
    rtl = false,
    draggedFavIndex = -1,
    dropGapIndex = -1,
    dropGapWidth = 0,
}) {
    if (!Number.isFinite(pointerAxis))
        return -1;

    // Collect live favorite slot logical indices and resting midpoints without
    // the virtual gap so the insertion boundary stays rock-steady while the
    // gap opens.
    const favSlots = [];
    for (let i = 0; i < slots.length; i++) {
        if (slots[i].favorite && !slots[i].removing)
            favSlots.push(i);
    }

    const favCount = favSlots.length;
    if (favCount === 0)
        return 0;

    // Compute live centers of favorites including any open gap so threshold
    // checks track the visible icons on screen cleanly.
    const layout = computeStripLayout({
        slots,
        spacing,
        rtl,
        dropGap: {index: dropGapIndex, width: dropGapWidth},
    });

    // Walk favorites in visual order and count how many favorite centers the
    // pointer has crossed.
    let visualPos = 0;
    const visualFavs = rtl ? [...favSlots].reverse() : favSlots;
    for (let v = 0; v < visualFavs.length; v++) {
        const item = layout.items[visualFavs[v]];
        if (!item)
            continue;
        if (pointerAxis >= item.center)
            visualPos = v + 1;
    }

    const logicalPos = rtl ? favCount - visualPos : visualPos;

    // Reordering a favorite directly before or after itself is a no-op.
    if (draggedFavIndex >= 0 &&
        (logicalPos === draggedFavIndex || logicalPos === draggedFavIndex + 1))
        return -1;

    return logicalPos;
}

/**
 * Analytic 1D hit-test along the live strip axis.
 *
 * @param {StripLayoutResult} layout computed strip layout
 * @param {number} pointerAxis pointer coordinate in live strip space (0..liveTotal)
 * @returns {LayoutSlotResult | null} hit slot or null
 */
export function hitTestStrip(layout, pointerAxis) {
    if (!layout || !Number.isFinite(pointerAxis) ||
        pointerAxis < 0 || pointerAxis > layout.liveTotal)
        return null;

    for (const idx of layout.visualOrder) {
        const item = layout.items[idx];
        if (!item || item.allocSize <= 0)
            continue;
        if (pointerAxis >= item.x && pointerAxis <= item.x + item.allocSize)
            return item;
    }
    return null;
}
