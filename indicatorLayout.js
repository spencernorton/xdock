// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

/**
 * Pure-ESM geometry, progress-bar layout, and dominant-color pixel sampling
 * for XDock's GPU-composited running indicators and Unity progress overlays.
 *
 * Zero GNOME Shell, Cairo, or Clutter dependencies — 100% Node-testable.
 */

export const RunningIndicatorStyle = Object.freeze({
    DEFAULT: 0,
    DOTS: 1,
    SQUARES: 2,
    DASHES: 3,
    SEGMENTED: 4,
    SOLID: 5,
    CILIORA: 6,
    METRO: 7,
    BINARY: 8,
    DOT: 9,
});

export const MAX_WINDOWS_CLASSES = 4;
export const DOMINANT_COLOR_ICON_SIZE = 64;

/**
 * @typedef {object} IndicatorShape
 * @property {number} cx center X in bottom-edge canonical coordinates
 * @property {number} cy center Y in bottom-edge canonical coordinates
 * @property {number} halfW half-width (>= 0)
 * @property {number} halfH half-height (>= 0)
 * @property {number} radius corner radius (== halfW == halfH for a circle, 0 for sharp rect)
 * @property {number} shade luminance shift (0 = body color, negative = darker Metro segment)
 */

/**
 * @typedef {object} IndicatorLayoutResult
 * @property {IndicatorShape[]} shapes up to 4 SDF primitives in canonical bottom-dock coords
 * @property {number} borderWidth effective stroke width (0 for unstroked styles like Metro)
 * @property {number} bandTop top Y of the tight GPU paint quad (canonical bottom-dock coords)
 * @property {number} bandBottom bottom Y of the tight GPU paint quad
 */

/**
 * @typedef {object} ProgressPillRect
 * @property {number} x left edge (px)
 * @property {number} y top edge (px)
 * @property {number} width width (px)
 * @property {number} height height (px)
 * @property {number} radius corner radius (px)
 * @property {number} lineWidth stroke width (px)
 */

/**
 * @typedef {object} DominantColorPalette
 * @property {string} lighter hex RGB string (#rrggbb)
 * @property {string} original hex RGB string (#rrggbb)
 * @property {string} darker hex RGB string (#rrggbb)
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
 * Compute up to 4 analytic SDF indicator primitives for any custom running
 * indicator style in canonical bottom-edge coordinates (`0..width`, `0..height`).
 *
 * Non-bottom dock edges rotate the actor around its center (`0/180/90/-90`),
 * keeping all style math identical across TOP, BOTTOM, LEFT, and RIGHT docks.
 *
 * @param {object} params layout inputs
 * @param {number} params.style one of RunningIndicatorStyle (1..9)
 * @param {number} params.width canonical indicator width (px)
 * @param {number} params.height canonical indicator height (px)
 * @param {number} params.windowsCount live window count for the app
 * @param {boolean} [params.focused] whether the app currently holds focus (used by METRO)
 * @param {number} [params.borderWidth] stroke width in px
 * @param {boolean} [params.backlitNoBorder] true when unity-backlit omits outer padding
 * @returns {IndicatorLayoutResult}
 */
export function computeIndicatorShapes({
    style,
    width,
    height,
    windowsCount,
    focused = false,
    borderWidth = 0,
    backlitNoBorder = false,
}) {
    const w = Number.isFinite(width) && width > 0 ? width : 0;
    const h = Number.isFinite(height) && height > 0 ? height : 0;
    const bw = Number.isFinite(borderWidth) && borderWidth > 0 ? borderWidth : 0;
    const rawCount = Number.isFinite(windowsCount) && windowsCount > 0
        ? Math.floor(windowsCount) : 0;
    const n = Math.min(rawCount, MAX_WINDOWS_CLASSES);

    /** @type {IndicatorShape[]} */
    const shapes = [];
    let effectiveBorder = bw;

    if (w <= 0 || h <= 0) {
        return {
            shapes,
            borderWidth: 0,
            bandTop: 0,
            bandBottom: 0,
        };
    }

    switch (style) {
    case RunningIndicatorStyle.DOTS: {
        if (n <= 0)
            break;
        const r = Math.max(w / 22, bw / 2);
        const spacing = r + bw;
        const startX = (w - 2 * n * r - (n - 1) * spacing) / 2;
        const cy = h - r - bw / 2;
        for (let i = 0; i < n; i++) {
            const cx = startX + (2 * i + 1) * r + i * spacing;
            shapes.push({cx, cy, halfW: r, halfH: r, radius: r, shade: 0});
        }
        break;
    }

    case RunningIndicatorStyle.DOT: {
        const r = Math.max(w / 26, bw / 2);
        const cx = w / 2;
        const cy = h - r - bw / 2;
        shapes.push({cx, cy, halfW: r, halfH: r, radius: r, shade: 0});
        break;
    }

    case RunningIndicatorStyle.SQUARES: {
        if (n <= 0)
            break;
        const size = Math.max(w / 11, bw);
        const spacing = Math.ceil(w / 18);
        const yOffset = h - bw - size;
        const startX = Math.floor((w - n * size - (n - 1) * spacing) / 2);
        const cy = yOffset + size / 2;
        for (let i = 0; i < n; i++) {
            const x = startX + i * (size + spacing);
            shapes.push({
                cx: x + size / 2,
                cy,
                halfW: size / 2,
                halfH: size / 2,
                radius: 0,
                shade: 0,
            });
        }
        break;
    }

    case RunningIndicatorStyle.DASHES: {
        if (n <= 0)
            break;
        const size = Math.max(w / 20, bw);
        const spacing = Math.ceil(w / 18);
        const dashLength = Math.max(1, Math.floor(w / 4) - spacing);
        const yOffset = h - bw - size;
        const startX = Math.floor((w - n * dashLength - (n - 1) * spacing) / 2);
        const cy = yOffset + size / 2;
        for (let i = 0; i < n; i++) {
            const x = startX + i * (dashLength + spacing);
            shapes.push({
                cx: x + dashLength / 2,
                cy,
                halfW: dashLength / 2,
                halfH: size / 2,
                radius: 0,
                shade: 0,
            });
        }
        break;
    }

    case RunningIndicatorStyle.SEGMENTED: {
        if (n <= 0)
            break;
        const size = Math.max(w / 20, bw);
        const spacing = Math.ceil(w / 18);
        const dashLength = Math.max(1, Math.ceil((w - (n - 1) * spacing) / n));
        const padding = backlitNoBorder ? 0 : bw;
        const yOffset = h - padding - size;
        const cy = yOffset + size / 2;
        for (let i = 0; i < n; i++) {
            const x = i * (dashLength + spacing);
            shapes.push({
                cx: x + dashLength / 2,
                cy,
                halfW: dashLength / 2,
                halfH: size / 2,
                radius: 0,
                shade: 0,
            });
        }
        break;
    }

    case RunningIndicatorStyle.SOLID: {
        const size = Math.max(w / 20, bw);
        const padding = backlitNoBorder ? 0 : bw;
        const yOffset = h - padding - size;
        shapes.push({
            cx: w / 2,
            cy: yOffset + size / 2,
            halfW: w / 2,
            halfH: size / 2,
            radius: 0,
            shade: 0,
        });
        break;
    }

    case RunningIndicatorStyle.CILIORA: {
        if (n <= 0)
            break;
        const size = Math.max(w / 20, bw);
        const spacing = size;
        const lineLength = Math.max(size, w - size * (n - 1) - spacing * (n - 1));
        const padding = backlitNoBorder ? 0 : bw;
        const yOffset = h - padding - size;
        const cy = yOffset + size / 2;
        shapes.push({
            cx: lineLength / 2,
            cy,
            halfW: lineLength / 2,
            halfH: size / 2,
            radius: 0,
            shade: 0,
        });
        for (let i = 1; i < n; i++) {
            const x = lineLength + i * spacing + (i - 1) * size;
            shapes.push({
                cx: x + size / 2,
                cy,
                halfW: size / 2,
                halfH: size / 2,
                radius: 0,
                shade: 0,
            });
        }
        break;
    }

    case RunningIndicatorStyle.METRO: {
        effectiveBorder = 0;
        const size = Math.max(w / 20, bw);
        const yOffset = h - size;
        const cy = yOffset + size / 2;
        if (n <= 1) {
            shapes.push({
                cx: w / 2,
                cy,
                halfW: w / 2,
                halfH: size / 2,
                radius: 0,
                shade: 0,
            });
        } else {
            const blackenedLength = (1 / 48) * w;
            const darkenedLength = focused ? (2 / 48) * w : (10 / 48) * w;
            const mainLen = Math.max(0, w - darkenedLength - blackenedLength);
            shapes.push({
                cx: mainLen / 2,
                cy,
                halfW: mainLen / 2,
                halfH: size / 2,
                radius: 0,
                shade: 0,
            });
            shapes.push({
                cx: mainLen + 0.5,
                cy,
                halfW: 0.5,
                halfH: size / 2,
                radius: 0,
                shade: -0.7,
            });
            shapes.push({
                cx: w - darkenedLength / 2,
                cy,
                halfW: darkenedLength / 2,
                halfH: size / 2,
                radius: 0,
                shade: -0.3,
            });
        }
        break;
    }

    case RunningIndicatorStyle.BINARY: {
        const binaryCount = Math.min(15, rawCount);
        const r = Math.max(w / 22, bw / 2);
        const size = Math.max(w / 11, bw);
        const spacing = Math.ceil(w / 18);
        const yOffset = h - size;
        const startX = Math.floor((w - 4 * size - 3 * spacing) / 2);
        const bits = binaryCount.toString(2).padStart(4, '0');
        for (let i = 0; i < 4; i++) {
            if (bits[i] === '1') {
                const cx = startX + (2 * i + 1) * r + i * spacing;
                const cy = yOffset - r - bw / 2;
                shapes.push({cx, cy, halfW: r, halfH: r, radius: r, shade: 0});
            } else {
                const x = startX + i * (size + spacing);
                const rectH = size / 3;
                const topY = yOffset - r - bw / 2 - size / 5;
                shapes.push({
                    cx: x + size / 2,
                    cy: topY + rectH / 2,
                    halfW: size / 2,
                    halfH: rectH / 2,
                    radius: 0,
                    shade: 0,
                });
            }
        }
        break;
    }

    default:
        break;
    }

    if (shapes.length === 0) {
        return {
            shapes,
            borderWidth: 0,
            bandTop: 0,
            bandBottom: 0,
        };
    }

    const halfStroke = effectiveBorder / 2 + 2;
    let minY = h;
    let maxY = 0;
    for (const s of shapes) {
        minY = Math.min(minY, s.cy - s.halfH - halfStroke);
        maxY = Math.max(maxY, s.cy + s.halfH + halfStroke);
    }

    return {
        shapes,
        borderWidth: effectiveBorder,
        bandTop: Math.max(0, Math.floor(minY)),
        bandBottom: Math.min(h, Math.ceil(maxY)),
    };
}

/**
 * Whether a running indicator style visually depends on app focus state.
 * Non-focus styles skip redundant redraws on window focus switches.
 *
 * @param {number} style one of RunningIndicatorStyle
 * @returns {boolean}
 */
export function styleDependsOnFocus(style) {
    return style === RunningIndicatorStyle.METRO;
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
        radius: h / 2,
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
        radius: bh / 2,
        lineWidth: barLineWidth,
    };

    return {track, bar};
}

/**
 * Convert an RGB triple [0..255] to HSV.
 *
 * @param {number} r red 0..255
 * @param {number} g green 0..255
 * @param {number} b blue 0..255
 * @returns {{h: number, s: number, v: number}}
 */
function rgbToHsv(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    const s = max === 0 ? 0 : d / max;
    const v = max / 255;

    if (d !== 0) {
        if (max === r)
            h = (g - b + d * (g < b ? 6 : 0)) / (6 * d);
        else if (max === g)
            h = (b - r + d * 2) / (6 * d);
        else
            h = (r - g + d * 4) / (6 * d);
    }
    return {h, s, v};
}

/**
 * Convert an HSV triple [0..1] to RGB [0..255].
 *
 * @param {number} h hue 0..1
 * @param {number} s saturation 0..1
 * @param {number} v value 0..1
 * @returns {{r: number, g: number, b: number}}
 */
function hsvToRgb(h, s, v) {
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    const sectors = [
        [v, t, p],
        [q, v, p],
        [p, v, t],
        [p, q, v],
        [t, p, v],
        [v, p, q],
    ];
    const [r, g, b] = sectors[((i % 6) + 6) % 6];
    return {
        r: Math.round(r * 255),
        g: Math.round(g * 255),
        b: Math.round(b * 255),
    };
}

/**
 * Scale RGB channels by `(1 + lum)` and return a `#rrggbb` string.
 *
 * @param {number} r red 0..255
 * @param {number} g green 0..255
 * @param {number} b blue 0..255
 * @param {number} lum luminance adjustment
 * @returns {string}
 */
export function shadeRgbHex(r, g, b, lum = 0) {
    const channels = [r, g, b];
    let hex = '#';
    for (let i = 0; i < 3; i++) {
        const scaled = Math.round(Math.min(Math.max(0, channels[i] + channels[i] * lum), 255));
        hex += scaled.toString(16).padStart(2, '0');
    }
    return hex;
}

/**
 * Extract the dominant Unity7-style backlight color palette directly from raw
 * pixbuf bytes without allocating intermediate boxed arrays. Supports both
 * 3-channel RGB and 4-channel RGBA buffers with arbitrary rowstride.
 *
 * @param {object} params raw pixbuf buffer
 * @param {Uint8Array | number[]} params.pixels byte buffer
 * @param {number} params.width image width in pixels
 * @param {number} params.height image height in pixels
 * @param {number} [params.nChannels] channels per pixel (3 or 4)
 * @param {number} [params.rowstride] byte stride between rows
 * @returns {DominantColorPalette | null}
 */
export function extractDominantColorFromPixels({
    pixels,
    width,
    height,
    nChannels = 4,
    rowstride = width * nChannels,
}) {
    if (!pixels || width <= 0 || height <= 0 || nChannels < 3)
        return null;

    const stepX = width >= 2 * DOMINANT_COLOR_ICON_SIZE
        ? Math.floor(width / DOMINANT_COLOR_ICON_SIZE) : 1;
    const stepY = height >= 2 * DOMINANT_COLOR_ICON_SIZE
        ? Math.floor(height / DOMINANT_COLOR_ICON_SIZE) : 1;
    const hasAlpha = nChannels >= 4;

    let total = 0;
    let rTotal = 0;
    let gTotal = 0;
    let bTotal = 0;

    for (let y = 0; y < height; y += stepY) {
        const rowBase = y * rowstride;
        for (let x = 0; x < width; x += stepX) {
            const offset = rowBase + x * nChannels;
            if (offset + 2 >= pixels.length)
                break;
            const r = pixels[offset];
            const g = pixels[offset + 1];
            const b = pixels[offset + 2];
            const a = hasAlpha ? pixels[offset + 3] : 255;

            const saturation = Math.max(r, g, b) - Math.min(r, g, b);
            const relevance = 0.1 * 255 * 255 + 0.9 * a * saturation;

            rTotal += r * relevance;
            gTotal += g * relevance;
            bTotal += b * relevance;
            total += relevance;
        }
    }

    if (!(total > 0))
        return null;

    const r = rTotal / total;
    const g = gTotal / total;
    const b = bTotal / total;
    const hsv = rgbToHsv(r, g, b);
    if (hsv.s > 0.15)
        hsv.s = 0.65;
    hsv.v = 0.90;

    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    return {
        lighter: shadeRgbHex(rgb.r, rgb.g, rgb.b, 0.2),
        original: shadeRgbHex(rgb.r, rgb.g, rgb.b, 0),
        darker: shadeRgbHex(rgb.r, rgb.g, rgb.b, -0.5),
    };
}
