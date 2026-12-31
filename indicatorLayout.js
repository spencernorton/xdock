// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

/**
 * Geometry of the running dot and the progress bar. Free of Shell imports, so
 * Node can test it.
 */

export const RunningIndicatorStyle = Object.freeze({
    DEFAULT: 0,
    DOT: 9,
});

export const MAX_WINDOWS_CLASSES = 4;

/**
 * @typedef {object} ProgressPillRect
 * @property {number} x left edge (px)
 * @property {number} y top edge (px)
 * @property {number} width width (px)
 * @property {number} height height (px)
 * @property {number} lineWidth stroke width (px)
 */

/**
 * Clamp a scalar into [min, max].
 *
 * @param {number} value input value
 * @param {number} min minimum bound
 * @param {number} max maximum bound
 * @returns {number}
 */
function clamp(value, min, max) {
    if (!Number.isFinite(value))
        return min;
    return Math.min(max, Math.max(min, value));
}

/**
 * The running dot at the bottom edge of its actor; the other dock sides rotate
 * the actor. The band is what has to be painted.
 *
 * @param {number} width actor width (px)
 * @param {number} height actor height (px)
 * @param {number} borderWidth stroke width (px)
 * @returns {{cx: number, cy: number, radius: number, bandTop: number, bandBottom: number}}
 */
export function computeDotGeometry(width, height, borderWidth) {
    const radius = Math.max(width / 26, borderWidth / 2);
    const cy = height - radius - borderWidth / 2;
    const reach = radius + borderWidth / 2 + 2;
    return {
        cx: width / 2,
        cy,
        radius,
        bandTop: Math.max(0, Math.floor(cy - reach)),
        bandBottom: Math.min(height, Math.ceil(cy + reach)),
    };
}

/**
 * Compute GPU progress-bar track and fill geometry matching UnityIndicator's
 * CSS theme parameters.
 *
 * @param {object} params layout inputs
 * @param {number} params.width actor width (px)
 * @param {number} params.height actor height (px)
 * @param {number} params.iconSize logical icon size (px)
 * @param {number} [params.scaleFactor] display scale factor
 * @param {number} params.progress clamped progress in [0, 1]
 * @param {boolean} [params.rtl] true for RTL text direction
 * @param {object} [params.theme] theme numeric overrides
 * @param {number | null} [params.theme.topOffset]
 * @param {number} [params.theme.horizontalPadding]
 * @param {number} [params.theme.verticalPadding]
 * @param {number} [params.theme.heightFactor]
 * @param {number} [params.theme.valign]
 * @param {number} [params.theme.trackLineWidth]
 * @param {number} [params.theme.barLineWidth]
 * @returns {{track: ProgressPillRect, bar: ProgressPillRect}}
 */
export function computeProgressBarGeometry({
    width,
    height,
    iconSize,
    scaleFactor = 1,
    progress = 0,
    rtl = false,
    theme = {},
}) {
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const scaledIcon = Math.max(0, iconSize * scale);
    const baseLine = Math.max(1, Math.floor(scale));

    const hPadFactor = clamp(theme.horizontalPadding ?? 0.05, 0, 1);
    const vPadFactor = clamp(theme.verticalPadding ?? 0.05, 0, 1);
    const heightFactor = clamp(theme.heightFactor ?? 0.20, 0, 1);
    const valign = clamp(theme.valign ?? 1, 0, 1);

    const hPad = scaledIcon * hPadFactor;
    const vPad = scaledIcon * vPadFactor;
    let x = Math.floor((width - scaledIcon) / 2) + hPad;
    let y = theme.topOffset !== undefined && theme.topOffset !== null &&
        Number.isFinite(theme.topOffset)
        ? theme.topOffset
        : Math.floor((height - scaledIcon) / 2);

    let w = Math.max(0, scaledIcon - 2 * hPad);
    let h = Math.max(0, Math.floor(Math.min(18 * scale, heightFactor * scaledIcon)));
    y += (scaledIcon - h - vPad) * valign;

    const trackLineWidth = baseLine * Math.max(0, theme.trackLineWidth ?? 1.0);
    x += trackLineWidth;
    y += trackLineWidth;
    w = Math.max(0, w - 2 * trackLineWidth);
    h = Math.max(0, h - 2 * trackLineWidth);

    const track = {
        x,
        y,
        width: w,
        height: h,
        lineWidth: trackLineWidth,
    };

    const barLineWidth = baseLine * Math.max(0, theme.barLineWidth ?? 1.0);
    const bx = x + barLineWidth;
    const by = y + barLineWidth;
    const bwMax = Math.max(0, w - 2 * barLineWidth);
    const bh = Math.max(0, h - 2 * barLineWidth);
    const clampedProgress = clamp(progress, 0, 1);
    const finishedW = Math.ceil(clampedProgress * bwMax);

    const bar = {
        x: rtl ? bx + bwMax - finishedW : bx,
        y: by,
        width: finishedW,
        height: bh,
        lineWidth: barLineWidth,
    };

    return {track, bar};
}
