// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    Cogl,
    GdkPixbuf,
    Gio,
    GObject,
    St,
} from './dependencies/gi.js';

import {animationsEnabled} from './animationSettings.js';
import {
    DOMINANT_COLOR_ICON_SIZE,
    MAX_WINDOWS_CLASSES,
    RunningIndicatorStyle,
    computeIndicatorShapes,
    computeProgressBarGeometry,
    extractDominantColorFromPixels,
    styleDependsOnFocus,
} from './indicatorLayout.js';
import {NotificationBadge} from './notificationBadge.js';

import {
    AppIcons,
    Docking,
    Motion,
    Utils,
} from './imports.js';

// motion_ms.fast: smooth reveal and conceal for GPU-composited running lights.
const INDICATOR_FADE_TIME = 190;

const INDICATOR_GLSL_DECL = `
uniform float u_w;
uniform float u_h;
uniform float u_aa;
uniform float u_opacity;
uniform float u_border_w;
uniform int u_count;
uniform vec4 u_fill;
uniform vec4 u_border;
uniform vec4 u_shapes[4];
uniform vec4 u_radii;
uniform vec4 u_shades;

float xdock_ind_rbox(vec2 p, vec2 half_sz, float r) {
    float rr = min(r, min(half_sz.x, half_sz.y));
    vec2 q = abs(p) - max(half_sz - vec2(rr), vec2(0.0));
    return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - rr;
}
`;

const INDICATOR_GLSL_BODY = `
vec2 pos = cogl_tex_coord_in[0].st * vec2(u_w, u_h);
float aa = max(u_aa, 0.35);
float half_bw = u_border_w * 0.5;
vec4 acc = vec4(0.0);

for (int i = 0; i < 4; i++) {
    if (i >= u_count)
        break;
    vec4 sh = u_shapes[i];
    float r = (i == 0) ? u_radii.x : ((i == 1) ? u_radii.y : ((i == 2) ? u_radii.z : u_radii.w));
    float lum = (i == 0) ? u_shades.x : ((i == 1) ? u_shades.y : ((i == 2) ? u_shades.z : u_shades.w));

    float sd = xdock_ind_rbox(pos - sh.xy, sh.zw, r);
    float outer_cov = (half_bw > 0.001)
        ? (1.0 - smoothstep(half_bw - aa, half_bw + aa, sd))
        : (1.0 - smoothstep(-aa, aa, sd));
    if (outer_cov <= 0.001)
        continue;

    float fill_cov = 1.0 - smoothstep(-aa, aa, sd);
    vec3 rgb = clamp(u_fill.rgb * (1.0 + lum), 0.0, 1.0);
    vec4 fill_pm = vec4(rgb * u_fill.a, u_fill.a);
    vec4 border_pm = vec4(u_border.rgb * u_border.a, u_border.a);
    vec4 col = (half_bw > 0.001)
        ? mix(border_pm, fill_pm, fill_cov)
        : fill_pm;
    col *= outer_cov;
    acc = col + acc * (1.0 - col.a);
}

cogl_color_out = acc * u_opacity;
`;

const PROGRESS_GLSL_DECL = `
uniform float u_w;
uniform float u_h;
uniform float u_aa;
uniform float u_opacity;
uniform vec4 u_track_rect;
uniform float u_track_bw;
uniform vec4 u_track_bg0;
uniform vec4 u_track_bg1;
uniform vec2 u_track_bg_off;
uniform vec4 u_track_bd0;
uniform vec4 u_track_bd1;
uniform vec2 u_track_bd_off;
uniform vec4 u_bar_rect;
uniform float u_bar_bw;
uniform vec4 u_bar_bg0;
uniform vec4 u_bar_bg1;
uniform vec2 u_bar_bg_off;
uniform vec4 u_bar_bd0;
uniform vec4 u_bar_bd1;
uniform vec2 u_bar_bd_off;

float xdock_prog_pill(vec2 p, vec4 rect) {
    vec2 half_sz = rect.zw * 0.5;
    float r = min(half_sz.x, half_sz.y);
    vec2 center = rect.xy + half_sz;
    vec2 q = abs(p - center) - max(half_sz - vec2(r), vec2(0.0));
    return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

vec4 xdock_prog_grad(vec4 c0, vec4 c1, vec2 off, float t) {
    float span = max(off.y - off.x, 0.0001);
    float f = clamp((t - off.x) / span, 0.0, 1.0);
    vec4 c = mix(c0, c1, f);
    return vec4(c.rgb * c.a, c.a);
}
`;

const PROGRESS_GLSL_BODY = `
vec2 pos = cogl_tex_coord_in[0].st * vec2(u_w, u_h);
float aa = max(u_aa, 0.35);
vec4 out_col = vec4(0.0);

if (u_track_rect.z > 0.5 && u_track_rect.w > 0.5) {
    float sd = xdock_prog_pill(pos, u_track_rect);
    float hbw = u_track_bw * 0.5;
    float outer = 1.0 - smoothstep(hbw - aa, hbw + aa, sd);
    if (outer > 0.001) {
        float t = clamp((pos.y - u_track_rect.y) / max(u_track_rect.w, 1.0), 0.0, 1.0);
        float fill = 1.0 - smoothstep(-aa, aa, sd);
        vec4 bg = xdock_prog_grad(u_track_bg0, u_track_bg1, u_track_bg_off, t);
        vec4 bd = xdock_prog_grad(u_track_bd0, u_track_bd1, u_track_bd_off, t);
        out_col = mix(bd, bg, fill) * outer;
    }
}

if (u_bar_rect.z > 0.5 && u_bar_rect.w > 0.5) {
    float sd = xdock_prog_pill(pos, u_bar_rect);
    float hbw = u_bar_bw * 0.5;
    float outer = 1.0 - smoothstep(hbw - aa, hbw + aa, sd);
    if (outer > 0.001) {
        float t = clamp((pos.y - u_bar_rect.y) / max(u_bar_rect.w, 1.0), 0.0, 1.0);
        float fill = 1.0 - smoothstep(-aa, aa, sd);
        vec4 bg = xdock_prog_grad(u_bar_bg0, u_bar_bg1, u_bar_bg_off, t);
        vec4 bd = xdock_prog_grad(u_bar_bd0, u_bar_bd1, u_bar_bd_off, t);
        vec4 bar_col = mix(bd, bg, fill) * outer;
        out_col = bar_col + out_col * (1.0 - bar_col.a);
    }
}

cogl_color_out = out_col * u_opacity;
`;

let sharedContext = null;
let sharedWhiteTex = null;
let sharedIndicatorTemplate = null;
let sharedProgressTemplate = null;

function ensureSharedGpuResources(context) {
    if (sharedContext === context && sharedWhiteTex &&
        sharedIndicatorTemplate && sharedProgressTemplate)
        return;

    const white = new Uint8Array([255, 255, 255, 255]);
    sharedWhiteTex = Cogl.Texture2D.new_from_data(
        context, 1, 1, Cogl.PixelFormat.RGBA_8888_PRE, 4, white
    );

    const makeTemplate = (decl, body) => {
        const pipeline = Cogl.Pipeline.new(context);
        pipeline.set_layer_texture(0, sharedWhiteTex);
        pipeline.set_layer_filters(0, Cogl.PipelineFilter.NEAREST, Cogl.PipelineFilter.NEAREST);
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, null);
        snippet.set_replace(body);
        pipeline.add_snippet(snippet);
        return pipeline;
    };

    sharedIndicatorTemplate = makeTemplate(INDICATOR_GLSL_DECL, INDICATOR_GLSL_BODY);
    sharedProgressTemplate = makeTemplate(PROGRESS_GLSL_DECL, PROGRESS_GLSL_BODY);
    sharedContext = context;
}

function colorToRgba(color) {
    if (!color)
        return [1, 1, 1, 1];
    return [
        color.red / 255,
        color.green / 255,
        color.blue / 255,
        color.alpha / 255,
    ];
}

/**
 * Pure-GPU Cogl SDF running indicator actor.
 *
 * Replaces St.DrawingArea + Cairo surfaces: allocates zero offscreen textures
 * or CPU surfaces, computes alignment in O(1) local allocation coordinates
 * without stage matrix inversions, paints only the thin indicator edge band,
 * and supports smooth GPU fade-in and fade-out without Cairo surface clearing.
 */
const GpuIndicatorActor = GObject.registerClass({
    GTypeName: 'XDockGpuIndicatorActor',
}, class GpuIndicatorActor extends Clutter.Actor {
    _init(source, side, resolvePaintData) {
        super._init({
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._source = source;
        this._horizontal = side === St.Side.TOP || side === St.Side.BOTTOM;
        this._resolvePaintData = resolvePaintData;
        this._context = null;
        this._pipeline = null;
        this._uniforms = null;
        this._lastKey = null;
        this._cachedShapes = null;
        this._frozenForFadeOut = false;
    }

    // Never intercept pointer picking or DND targets.
    vfunc_pick(_pickContext) {}

    // Reset cached GPU payload so next paint reads fresh live indicator state.
    invalidateVisual() {
        this._cachedShapes = null;
        this._lastKey = null;
        this.queue_redraw();
    }

    // Preserve last rendered shapes during fade-out (live running state is
    // already false, so freezing the cached uniforms gives clean GPU conceal).
    freezeForFadeOut() {
        this._frozenForFadeOut = true;
    }

    unfreeze() {
        this._frozenForFadeOut = false;
    }

    vfunc_allocate(box) {
        const size = Math.min(box.get_width(), box.get_height());
        box.x1 += (box.get_width() - size) / 2;
        box.y1 += (box.get_height() - size) / 2;
        box.x2 = box.x1 + size;
        box.y2 = box.y1 + size;

        // Keep the indicator centered directly under `_iconBin` in O(1) local
        // allocation space (zero stage-transform matrix round-trips).
        const bin = this._source?.icon?._iconBin;
        const parent = this.get_parent();
        if (this.visible && bin?.has_allocation() && parent) {
            let offsetX = 0;
            let offsetY = 0;
            let cur = bin;
            let hops = 0;
            while (cur && cur !== parent && hops < 8) {
                const cb = cur.get_allocation_box();
                offsetX += cb.x1;
                offsetY += cb.y1;
                cur = cur.get_parent();
                hops++;
            }
            if (cur === parent) {
                const binBox = bin.get_allocation_box();
                if (this._horizontal) {
                    const cx = offsetX + binBox.get_width() / 2;
                    box.x1 = cx - size / 2;
                    box.x2 = box.x1 + size;
                } else {
                    const cy = offsetY + binBox.get_height() / 2;
                    box.y1 = cy - size / 2;
                    box.y2 = box.y1 + size;
                }
            }
        }

        super.vfunc_allocate(box);
    }

    _ensurePipeline(context) {
        if (this._context === context && this._pipeline)
            return;
        ensureSharedGpuResources(context);
        const pipeline = sharedIndicatorTemplate.copy();
        this._context = context;
        this._pipeline = pipeline;
        this._uniforms = {
            w: pipeline.get_uniform_location('u_w'),
            h: pipeline.get_uniform_location('u_h'),
            aa: pipeline.get_uniform_location('u_aa'),
            opacity: pipeline.get_uniform_location('u_opacity'),
            borderW: pipeline.get_uniform_location('u_border_w'),
            count: pipeline.get_uniform_location('u_count'),
            fill: pipeline.get_uniform_location('u_fill'),
            border: pipeline.get_uniform_location('u_border'),
            shapes: pipeline.get_uniform_location('u_shapes'),
            radii: pipeline.get_uniform_location('u_radii'),
            shades: pipeline.get_uniform_location('u_shades'),
        };
        this._lastKey = null;
    }

    vfunc_paint_node(node, paintContext) {
        if (!this.mapped)
            return;
        const {width: w, height: h} = this;
        const opacity = this.get_paint_opacity() / 255;
        if (w < 2 || h < 2 || opacity <= 0.004)
            return;

        const context = paintContext.get_framebuffer?.()?.get_context?.();
        if (!context)
            return;

        this._ensurePipeline(context);

        let data = this._cachedShapes;
        if (!this._frozenForFadeOut || !data) {
            data = this._resolvePaintData(w, h);
            if (!data || !data.layout.shapes.length)
                return;
            this._cachedShapes = data;
        }

        const {layout, fillRgba, borderRgba} = data;
        const {shapes, borderWidth, bandTop, bandBottom} = layout;
        if (shapes.length === 0 || bandBottom <= bandTop)
            return;

        const resourceScale = this.get_resource_scale?.() || 1;
        const aa = 0.65 / Math.max(resourceScale, 1);

        const shapesFlat = new Array(16).fill(0);
        const radii = [0, 0, 0, 0];
        const shades = [0, 0, 0, 0];
        const count = Math.min(4, shapes.length);
        for (let i = 0; i < count; i++) {
            const s = shapes[i];
            shapesFlat[i * 4] = s.cx;
            shapesFlat[i * 4 + 1] = s.cy;
            shapesFlat[i * 4 + 2] = s.halfW;
            shapesFlat[i * 4 + 3] = s.halfH;
            radii[i] = s.radius;
            shades[i] = s.shade;
        }

        const key = `${w}|${h}|${aa.toFixed(3)}|${opacity.toFixed(4)}|${borderWidth}|${count}|` +
            `${fillRgba.join(',')}|${borderRgba.join(',')}|` +
            `${shapesFlat.join(',')}|${radii.join(',')}|${shades.join(',')}`;

        if (key !== this._lastKey) {
            const p = this._pipeline;
            const u = this._uniforms;
            if (u.w > -1)
                p.set_uniform_1f(u.w, w);
            if (u.h > -1)
                p.set_uniform_1f(u.h, h);
            if (u.aa > -1)
                p.set_uniform_1f(u.aa, aa);
            if (u.opacity > -1)
                p.set_uniform_1f(u.opacity, opacity);
            if (u.borderW > -1)
                p.set_uniform_1f(u.borderW, borderWidth);
            if (u.count > -1)
                p.set_uniform_1i(u.count, count);
            if (u.fill > -1)
                p.set_uniform_float(u.fill, 4, 1, fillRgba);
            if (u.border > -1)
                p.set_uniform_float(u.border, 4, 1, borderRgba);
            if (u.shapes > -1)
                p.set_uniform_float(u.shapes, 4, 4, shapesFlat);
            if (u.radii > -1)
                p.set_uniform_float(u.radii, 4, 1, radii);
            if (u.shades > -1)
                p.set_uniform_float(u.shades, 4, 1, shades);
            this._lastKey = key;
        }

        const pNode = new Clutter.PipelineNode(this._pipeline);
        pNode.set_name('XDockRunningIndicator');
        pNode.add_texture_rectangle(
            new Clutter.ActorBox({x1: 0, y1: bandTop, x2: w, y2: bandBottom}),
            0, bandTop / h,
            1, bandBottom / h
        );
        node.add_child(pNode);
    }

    cleanup() {
        this._pipeline = null;
        this._uniforms = null;
        this._context = null;
        this._cachedShapes = null;
        this._source = null;
    }
});

/**
 * Pure-GPU Cogl SDF progress bar overlay for UnityIndicator.
 *
 * Keeps CSS theme-node token lookup (`-progress-bar-*`) cached on style-changed
 * and renders both track and bar pills in one GPU pass with zero Cairo surfaces.
 */
const GpuProgressBarActor = GObject.registerClass({
    GTypeName: 'XDockGpuProgressBarActor',
}, class GpuProgressBarActor extends St.Widget {
    _init(source, readStyle) {
        super._init({
            style_class: 'progress-bar',
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._source = source;
        this._readStyle = readStyle;
        this._progress = 0;
        this._themeCache = null;
        this._context = null;
        this._pipeline = null;
        this._uniforms = null;
        this._lastKey = null;
        this.connect('style-changed', () => {
            this._themeCache = null;
            this._lastKey = null;
        });
    }

    vfunc_pick(_pickContext) {}

    setProgress(progress) {
        const clamped = Math.min(1, Math.max(0, progress));
        if (Math.abs(clamped - this._progress) < 0.0005)
            return;
        this._progress = clamped;
        this._lastKey = null;
        this.queue_redraw();
    }

    _ensurePipeline(context) {
        if (this._context === context && this._pipeline)
            return;
        ensureSharedGpuResources(context);
        const pipeline = sharedProgressTemplate.copy();
        this._context = context;
        this._pipeline = pipeline;
        this._uniforms = {
            w: pipeline.get_uniform_location('u_w'),
            h: pipeline.get_uniform_location('u_h'),
            aa: pipeline.get_uniform_location('u_aa'),
            opacity: pipeline.get_uniform_location('u_opacity'),
            trackRect: pipeline.get_uniform_location('u_track_rect'),
            trackBw: pipeline.get_uniform_location('u_track_bw'),
            trackBg0: pipeline.get_uniform_location('u_track_bg0'),
            trackBg1: pipeline.get_uniform_location('u_track_bg1'),
            trackBgOff: pipeline.get_uniform_location('u_track_bg_off'),
            trackBd0: pipeline.get_uniform_location('u_track_bd0'),
            trackBd1: pipeline.get_uniform_location('u_track_bd1'),
            trackBdOff: pipeline.get_uniform_location('u_track_bd_off'),
            barRect: pipeline.get_uniform_location('u_bar_rect'),
            barBw: pipeline.get_uniform_location('u_bar_bw'),
            barBg0: pipeline.get_uniform_location('u_bar_bg0'),
            barBg1: pipeline.get_uniform_location('u_bar_bg1'),
            barBgOff: pipeline.get_uniform_location('u_bar_bg_off'),
            barBd0: pipeline.get_uniform_location('u_bar_bd0'),
            barBd1: pipeline.get_uniform_location('u_bar_bd1'),
            barBdOff: pipeline.get_uniform_location('u_bar_bd_off'),
        };
        this._lastKey = null;
    }

    vfunc_paint_node(node, paintContext) {
        if (!this.mapped || !this._source?.icon)
            return;
        const {width: w, height: h} = this;
        const opacity = this.get_paint_opacity() / 255;
        if (w < 4 || h < 4 || opacity <= 0.004)
            return;

        const context = paintContext.get_framebuffer?.()?.get_context?.();
        if (!context)
            return;

        this._ensurePipeline(context);
        this._themeCache ??= this._readStyle(this.get_theme_node());

        const style = this._themeCache;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const resourceScale = this.get_resource_scale?.() || scaleFactor || 1;
        const aa = 0.65 / Math.max(resourceScale, 1);
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;

        const {track, bar} = computeProgressBarGeometry({
            width: w,
            height: h,
            iconSize: this._source.icon.iconSize,
            scaleFactor,
            progress: this._progress,
            rtl,
            theme: {
                topOffset: style.topOffset,
                horizontalPadding: style.horizontalPadding,
                verticalPadding: style.verticalPadding,
                heightFactor: style.heightFactor,
                valign: style.valign,
                trackLineWidth: style.track.lineWidth,
                barLineWidth: style.bar.lineWidth,
            },
        });

        const key = `${w}|${h}|${opacity.toFixed(4)}|${this._progress.toFixed(4)}|${rtl}|` +
            `${track.x}|${track.y}|${track.width}|${track.height}|${bar.x}|${bar.width}`;

        if (key !== this._lastKey) {
            const p = this._pipeline;
            const u = this._uniforms;
            const setVec4 = (loc, arr) => {
                if (loc > -1)
                    p.set_uniform_float(loc, 4, 1, arr);
            };
            const setVec2 = (loc, arr) => {
                if (loc > -1)
                    p.set_uniform_float(loc, 2, 1, arr);
            };
            const set1f = (loc, val) => {
                if (loc > -1)
                    p.set_uniform_1f(loc, val);
            };

            set1f(u.w, w);
            set1f(u.h, h);
            set1f(u.aa, aa);
            set1f(u.opacity, opacity);
            setVec4(u.trackRect, [track.x, track.y, track.width, track.height]);
            set1f(u.trackBw, track.lineWidth);
            setVec4(u.trackBg0, colorToRgba(style.track.background.colorStart));
            setVec4(u.trackBg1, colorToRgba(
                style.track.background.colorEnd ?? style.track.background.colorStart));
            setVec2(u.trackBgOff, [
                style.track.background.offsetStart, style.track.background.offsetEnd,
            ]);
            setVec4(u.trackBd0, colorToRgba(style.track.border.colorStart));
            setVec4(u.trackBd1, colorToRgba(
                style.track.border.colorEnd ?? style.track.border.colorStart));
            setVec2(u.trackBdOff, [
                style.track.border.offsetStart, style.track.border.offsetEnd,
            ]);

            setVec4(u.barRect, [bar.x, bar.y, bar.width, bar.height]);
            set1f(u.barBw, bar.lineWidth);
            setVec4(u.barBg0, colorToRgba(style.bar.background.colorStart));
            setVec4(u.barBg1, colorToRgba(
                style.bar.background.colorEnd ?? style.bar.background.colorStart));
            setVec2(u.barBgOff, [
                style.bar.background.offsetStart, style.bar.background.offsetEnd,
            ]);
            setVec4(u.barBd0, colorToRgba(style.bar.border.colorStart));
            setVec4(u.barBd1, colorToRgba(
                style.bar.border.colorEnd ?? style.bar.border.colorStart));
            setVec2(u.barBdOff, [
                style.bar.border.offsetStart, style.bar.border.offsetEnd,
            ]);
            this._lastKey = key;
        }

        const pad = Math.ceil(track.lineWidth) + 2;
        const y1 = Math.max(0, Math.floor(track.y - pad));
        const y2 = Math.min(h, Math.ceil(track.y + track.height + pad));
        if (y2 <= y1)
            return;

        const pNode = new Clutter.PipelineNode(this._pipeline);
        pNode.set_name('XDockProgressBar');
        pNode.add_texture_rectangle(
            new Clutter.ActorBox({x1: 0, y1, x2: w, y2}),
            0, y1 / h,
            1, y2 / h
        );
        node.add_child(pNode);
    }

    cleanup() {
        this._pipeline = null;
        this._uniforms = null;
        this._context = null;
        this._themeCache = null;
        this._source = null;
    }
});

/*
 * Main indicator composite coordinating running lights, notification/trash badges,
 * and Unity progress overlays.
 */
export class AppIconIndicator {
    constructor(source) {
        this._indicators = [];

        let runningIndicatorStyle;
        const {settings} = Docking.DockManager;
        if (settings.applyCustomTheme)
            runningIndicatorStyle = RunningIndicatorStyle.DOTS;
        else
            ({runningIndicatorStyle} = settings);

        this._source = source;
        this._unityIndicator = null;
        if (source.app?.isTrash) {
            if (settings.showIconsEmblems)
                this._indicators.push(new TrashBadgeIndicator(source));
        } else if (settings.showIconsEmblems &&
            Docking.DockManager.getDefault().remoteModel) {
            this._unityIndicator = new UnityIndicator(source);
            this._indicators.push(this._unityIndicator);
        }

        let runningIndicator;
        if (runningIndicatorStyle === RunningIndicatorStyle.DEFAULT)
            runningIndicator = new RunningIndicatorDefault(source);
        else if (runningIndicatorStyle >= RunningIndicatorStyle.DOTS &&
            runningIndicatorStyle <= RunningIndicatorStyle.DOT)
            runningIndicator = new GpuRunningIndicator(source, runningIndicatorStyle);
        else
            runningIndicator = new RunningIndicatorBase(source);

        this._indicators.push(runningIndicator);
    }

    get notificationsCount() {
        return this._indicators.reduce((count, indicator) =>
            count + (indicator.notificationsCount ?? 0), 0);
    }

    get progress() {
        return this._indicators.reduce((progress, indicator) =>
            Math.max(progress, indicator.progress ?? -1), -1);
    }

    syncNotificationsState() {
        if (!this._source || this._source.app?.isTrash)
            return;

        if (!this._unityIndicator && Docking.DockManager.settings.showIconsEmblems &&
            Docking.DockManager.getDefault().remoteModel) {
            this._unityIndicator = new UnityIndicator(this._source);
            this._indicators.push(this._unityIndicator);
            return;
        }

        this._unityIndicator?.syncNotificationsState();
    }

    update() {
        for (let i = 0; i < this._indicators.length; i++)
            this._indicators[i].update();
    }

    destroy() {
        const indicators = this._indicators;
        this._indicators = [];
        this._unityIndicator = null;
        this._source = null;
        indicators.forEach(indicator => indicator.destroy());
    }
}

class IndicatorBase {
    constructor(source) {
        this._source = source;
        this._signalsHandler = new Utils.GlobalSignalsHandler(this._source);
    }

    update() {}

    destroy() {
        this._source = null;
        this._signalsHandler.destroy();
        this._signalsHandler = null;
    }
}

class RunningIndicatorBase extends IndicatorBase {
    constructor(source, style = RunningIndicatorStyle.DEFAULT) {
        super(source);

        this._style = style;
        this._side = Utils.getPosition();
        this.__dominantColorExtractor = null;
        this._backlightActive = false;
        this._glossyActor = null;
        this._signalsHandler.add(this._source, 'notify::running', () => this.update());
        if (styleDependsOnFocus(style))
            this._signalsHandler.add(this._source, 'notify::focused', () => this.update());
        this._signalsHandler.add(this._source, 'notify::windows-count', () => this._onWindowsCountChanged());
        this.update();
    }

    get _dominantColorExtractor() {
        if (!this.__dominantColorExtractor)
            this.__dominantColorExtractor = new DominantColorExtractor(this._source.app);
        return this.__dominantColorExtractor;
    }

    get _number() {
        return Math.min(this._source.windowsCount, MAX_WINDOWS_CLASSES);
    }

    _onWindowsCountChanged() {
        this._updateCounterClass();
    }

    update() {
        this._updateCounterClass();
        this._updateDefaultDot();
    }

    _updateCounterClass() {
        for (let i = 1; i <= MAX_WINDOWS_CLASSES; i++) {
            const className = `running${i}`;
            if (i !== this._number)
                this._source.remove_style_class_name(className);
            else
                this._source.add_style_class_name(className);
        }
    }

    _updateDefaultDot() {
        if (this._source.running)
            this._source._dot.show();
        else
            this._source._dot.hide();
    }

    _hideDefaultDot() {
        this._source._dot.opacity = 0;
    }

    _restoreDefaultDot() {
        this._source._dot.opacity = 255;
    }

    _applyBacklightPalette(colorPalette) {
        if (!this._source || !this._backlightActive || !this._source.running)
            return;

        if (!colorPalette) {
            this._source._iconContainer.set_style(
                'border-radius: 5px;' +
                'background-gradient-direction: vertical;' +
                'background-gradient-start: #e0e0e0;' +
                'background-gradient-end: darkgray;'
            );
            return;
        }

        this._source._iconContainer.set_style(
            'border-radius: 5px;' +
            'background-gradient-direction: vertical;' +
            `background-gradient-start: ${colorPalette.original};` +
            `background-gradient-end: ${colorPalette.darker};`
        );
    }

    _enableBacklight() {
        const palette = this._dominantColorExtractor.getColorPalette(readyPalette => {
            this._applyBacklightPalette(readyPalette);
        });
        this._applyBacklightPalette(palette);
    }

    _disableBacklight() {
        this._source?._iconContainer?.set_style(null);
    }

    _clearGlossy() {
        if (this._glossyActor) {
            this._glossyActor.set_style(null);
            this._glossyActor = null;
        }
    }

    destroy() {
        this._disableBacklight();
        this._clearGlossy();
        this._restoreDefaultDot();
        this.__dominantColorExtractor?.cancel?.();
        this.__dominantColorExtractor = null;

        super.destroy();
    }
}

class RunningIndicatorDefault extends RunningIndicatorBase {
    constructor(source) {
        super(source, RunningIndicatorStyle.DEFAULT);
        this._source.add_style_class_name('default');
    }

    destroy() {
        this._source.remove_style_class_name('default');
        super.destroy();
    }
}

/**
 * Unified pure-GPU running indicator backing all 9 custom styles
 * (DOTS, SQUARES, DASHES, SEGMENTED, SOLID, CILIORA, METRO, BINARY, DOT).
 */
class GpuRunningIndicator extends RunningIndicatorBase {
    constructor(source, style) {
        super(source, style);

        this._hideDefaultDot();

        if (style === RunningIndicatorStyle.METRO)
            this._source.add_style_class_name('metro');

        this._area = new GpuIndicatorActor(source, this._side,
            (w, h) => this._resolvePaintData(w, h));
        this._area.set_pivot_point(0.5, 0.5);

        switch (this._side) {
        case St.Side.TOP:
            this._area.rotation_angle_z = 180;
            break;
        case St.Side.LEFT:
            this._area.rotation_angle_z = 90;
            break;
        case St.Side.RIGHT:
            this._area.rotation_angle_z = -90;
            break;
        default:
            break;
        }

        this._source._iconContainer.add_child(this._area);

        // Seed from live state so already-running apps show immediately.
        this._indicatorVisible = Boolean(this._source.running);
        this._area.visible = this._indicatorVisible;

        const keys = [
            'custom-theme-running-dots-color',
            'custom-theme-running-dots-border-color',
            'custom-theme-running-dots-border-width',
            'custom-theme-customize-running-dots',
            'unity-backlit-items',
            'apply-glossy-effect',
            'running-indicator-dominant-color',
        ];
        keys.forEach(key => {
            this._signalsHandler.add(
                Docking.DockManager.settings,
                `changed::${key}`,
                () => this.update()
            );
        });

        const {extension} = Docking.DockManager;
        this._glossyBackgroundStyle = `background-image: url('${extension.path}/media/glossy.svg');` +
            'background-size: contain;';
    }

    _onWindowsCountChanged() {
        super._onWindowsCountChanged();
        if (!this._area || !this._source.running)
            return;
        if (this._style !== RunningIndicatorStyle.DOT &&
            this._style !== RunningIndicatorStyle.SOLID)
            this._area.invalidateVisual();
    }

    update() {
        super.update();
        this._syncBacklight();

        if (!this._area)
            return;

        const running = Boolean(this._source.running);
        const transition = Motion.planIndicatorTransition({
            wasVisible: this._indicatorVisible,
            running,
        });
        this._indicatorVisible = running;

        if (transition === Motion.IndicatorTransition.REPAINT) {
            if (running)
                this._area.invalidateVisual();
            return;
        }

        this._area.remove_all_transitions();

        if (transition === Motion.IndicatorTransition.REVEAL) {
            this._area.unfreeze();
            this._area.visible = true;
            this._area.opacity = 0;
            this._area.invalidateVisual();
            this._area.ease({
                opacity: 255,
                duration: animationsEnabled() ? INDICATOR_FADE_TIME : 0,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            return;
        }

        // HIDE: pure-GPU SDF keeps the last shapes intact through fade-out.
        if (animationsEnabled() && this._area.visible && this._area.opacity > 0) {
            this._area.freezeForFadeOut();
            this._area.ease({
                opacity: 0,
                duration: INDICATOR_FADE_TIME,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                onComplete: () => {
                    if (!this._area || this._indicatorVisible)
                        return;
                    this._area.visible = false;
                    this._area.opacity = 255;
                    this._area.unfreeze();
                },
            });
        } else {
            this._area.unfreeze();
            this._area.opacity = 255;
            this._area.visible = false;
        }
    }

    _syncBacklight() {
        const {settings} = Docking.DockManager;
        if (!settings.applyCustomTheme && settings.unityBacklitItems) {
            this._backlightActive = true;
            const [icon] = this._source._iconContainer.get_children();
            if (settings.applyGlossyEffect && icon) {
                this._glossyActor = icon;
                icon.set_style(this._glossyBackgroundStyle);
            } else {
                this._clearGlossy();
            }
            if (this._source.running)
                this._enableBacklight();
            else
                this._disableBacklight();
        } else if (this._backlightActive) {
            this._backlightActive = false;
            this._disableBacklight();
            this._clearGlossy();
        }
    }

    _resolveColors() {
        const themeNode = this._source._dot.get_theme_node();
        let borderColor = themeNode.get_border_color(this._side);
        let borderWidth = themeNode.get_border_width(this._side);
        let bodyColor = themeNode.get_background_color();

        const {settings} = Docking.DockManager;
        if (!settings.applyCustomTheme) {
            if (settings.unityBacklitItems) {
                const palette = this._dominantColorExtractor.getColorPalette(() => {
                    this._area?.invalidateVisual();
                });
                borderWidth = 2;
                if (palette) {
                    [, borderColor] = Cogl.Color.from_string(palette.lighter);
                    [, bodyColor] = Cogl.Color.from_string(palette.darker);
                } else {
                    [, borderColor] = Cogl.Color.from_string('white');
                    [, bodyColor] = Cogl.Color.from_string('gray');
                }
            }

            if (settings.runningIndicatorDominantColor) {
                const palette = this._dominantColorExtractor.getColorPalette(() => {
                    this._area?.invalidateVisual();
                });
                if (palette)
                    [, bodyColor] = Cogl.Color.from_string(palette.original);
                else
                    [, bodyColor] = Cogl.Color.from_string(settings.customThemeRunningDotsColor);
            }

            if (settings.customThemeCustomizeRunningDots) {
                [, borderColor] = Cogl.Color.from_string(settings.customThemeRunningDotsBorderColor);
                borderWidth = settings.customThemeRunningDotsBorderWidth;
                [, bodyColor] = Cogl.Color.from_string(settings.customThemeRunningDotsColor);
            }
        }

        return {borderColor, borderWidth, bodyColor};
    }

    _resolvePaintData(width, height) {
        if (!this._source?.running)
            return null;

        const {borderColor, borderWidth, bodyColor} = this._resolveColors();
        const {settings} = Docking.DockManager;
        const backlitNoBorder = Boolean(settings.unityBacklitItems &&
            !settings.customThemeCustomizeRunningDots);

        const layout = computeIndicatorShapes({
            style: this._style,
            width,
            height,
            windowsCount: this._source.windowsCount,
            focused: Boolean(this._source.focused),
            borderWidth,
            backlitNoBorder,
        });

        return {
            layout,
            fillRgba: colorToRgba(bodyColor),
            borderRgba: colorToRgba(borderColor),
        };
    }

    destroy() {
        if (this._style === RunningIndicatorStyle.METRO)
            this._source.remove_style_class_name('metro');
        this._area.remove_all_transitions();
        this._area.cleanup();
        this._area.destroy();
        delete this._area;
        super.destroy();
    }
}

/*
 * Live item-count badge for the dock Trash icon, reusing NotificationBadge's
 * frosted-tint pill and flip animation without allocating a LauncherEntry.
 */
class TrashBadgeIndicator extends IndicatorBase {
    constructor(source) {
        super(source);
        const {appInfo} = source.app;
        const {settings} = Docking.DockManager;
        const readStyle = () => St.Settings.get().high_contrast
            ? 'high-contrast'
            : settings.get_string('notification-badge-style');
        const adapter = {
            subscribe: (_id, callback) => {
                const signals = new Utils.GlobalSignalsHandler();
                const push = animate => callback(appInfo.item_count ?? 0, animate, readStyle());
                signals.add(
                    [appInfo, 'notify::item-count', () => push(true)],
                    [St.Settings.get(), 'notify::high-contrast', () => push(false)],
                    [settings, 'changed::notification-badge-style', () => push(false)]);
                push(false);
                return () => signals.destroy();
            },
        };
        this._badge = new NotificationBadge(source, adapter);
    }

    destroy() {
        this._badge?.destroy();
        this._badge = null;
        super.destroy();
    }
}

/*
 * Unity-like notification badge and pure-GPU progress overlay.
 */
export class UnityIndicator extends IndicatorBase {
    static defaultProgressBar = {
        background: {
            colorStart: {red: 204, green: 204, blue: 204, alpha: 255},
            colorEnd: null,
        },
        border: {
            colorStart: {red: 230, green: 230, blue: 230, alpha: 255},
            colorEnd: null,
        },
    };

    static defaultProgressBarTrack = {
        background: {
            colorStart: {red: 64, green: 64, blue: 64, alpha: 255},
            colorEnd: {red: 89, green: 89, blue: 89, alpha: 255},
            offsetStart: 0.4,
            offsetEnd: 0.9,
        },
        border: {
            colorStart: {red: 128, green: 128, blue: 128, alpha: 26},
            colorEnd: {red: 204, green: 204, blue: 204, alpha: 102},
            offsetStart: 0.5,
            offsetEnd: 0.9,
        },
    };

    constructor(source) {
        super(source);

        const {remoteModel, badgeCounts, notificationsMonitor} = Docking.DockManager.getDefault();
        const remoteEntry = remoteModel.lookupById(this._source.app.id);
        this._remoteEntry = remoteEntry;
        this._badgeCounts = badgeCounts;
        this._badge = null;
        this._progressOverlayArea = null;
        this._progress = 0;
        this._notificationsCount = 0;
        this._unsubscribeCount = badgeCounts.subscribe(this._source.app.id, count => {
            this._notificationsCount = count;
            this._updateAccessibleName();
        });

        this._signalsHandler.add([
            remoteEntry,
            ['progress-changed', 'progress-visible-changed'],
            (_sender, {progress, progress_visible: progressVisible}) =>
                this.setProgress(progressVisible ? progress : -1),
        ], [
            remoteEntry,
            'urgent-changed',
            (_sender, {urgent}) => this.setUrgent(urgent),
        ], [
            remoteEntry,
            'updating-changed',
            (_sender, {updating}) => this.setUpdating(updating),
        ], [
            notificationsMonitor,
            'state-changed',
            () => this.syncNotificationsState(),
        ], [
            this._source,
            'style-changed',
            () => this._updateIconStyle(),
        ], [
            this._source,
            'destroy',
            () => this.destroy(),
        ]);

        this.setProgress(this._remoteEntry.progress_visible
            ? this._remoteEntry.progress : -1);
        this.setUpdating(this._remoteEntry.updating);
        this.syncNotificationsState();
    }

    syncNotificationsState() {
        if (!this._source || !this._remoteEntry)
            return;

        // Only the unread counter and urgency follow Do Not Disturb; progress
        // bars and quicklists stay active.
        const {dndMode} = Docking.DockManager.getDefault().notificationsMonitor;
        if (dndMode) {
            this._badge?.destroy();
            this._badge = null;
        } else if (!this._badge) {
            this._badge = new NotificationBadge(this._source, this._badgeCounts);
        }

        this.setUrgent(this._remoteEntry.urgent);
    }

    get notificationsCount() {
        if (Docking.DockManager.getDefault().notificationsMonitor.dndMode)
            return 0;
        return this._notificationsCount;
    }

    get progress() {
        return this._progressOverlayArea ? this._progress : -1;
    }

    _updateAccessibleName() {
        if (!this._source || this._source._floatGone)
            return;
        AppIcons.updateIconAccessibleName({
            icon: this._source,
            overlayNumber: this._source.overlayNumber ?? -1,
            indicatorCount: this.notificationsCount,
            progress: this.progress,
            urgent: this._source.urgent,
        });
    }

    destroy() {
        if (!this._source)
            return;
        this._unsubscribeCount?.();
        this._unsubscribeCount = null;
        this._notificationsCount = 0;
        this._badge?.destroy();
        this._badge = null;
        this._hideProgressOverlay();
        this.setUrgent(false);
        this.setUpdating(false);
        this._updateAccessibleName();
        this._remoteEntry = null;

        super.destroy();
    }

    _showProgressOverlay() {
        if (!this._progressOverlayArea) {
            this._progressOverlayArea = new GpuProgressBarActor(
                this._source, node => this._readProgressTheme(node));
            this._source._iconContainer.add_child(this._progressOverlayArea);
        }
        this._progressOverlayArea.setProgress(this._progress);
    }

    _hideProgressOverlay() {
        this._progressOverlayArea?.cleanup();
        this._progressOverlayArea?.destroy();
        this._progressOverlayArea = null;
    }

    _readThemeDoubleValue(node, elementName, defaultValue) {
        const [hasValue, value] = node.lookup_double(elementName, false);
        return hasValue ? value : defaultValue;
    }

    _readGradientData(node, elementName, defaultValues) {
        const output = {
            colorStart: defaultValues.colorStart,
            colorEnd: defaultValues.colorEnd,
            offsetStart: defaultValues.offsetStart ?? 0.0,
            offsetEnd: defaultValues.offsetEnd ?? 1.0,
        };

        const [hasElementName, elementNameValue] = node.lookup_color(elementName, false);
        if (hasElementName) {
            output.colorStart = elementNameValue;
            output.colorEnd = null;
        } else {
            const [hasColorStart, colorStartValue] = node.lookup_color(
                `${elementName}-color-start`, false);
            const [hasColorEnd, colorEndValue] = node.lookup_color(
                `${elementName}-color-end`, false);
            if (hasColorStart && hasColorEnd) {
                output.colorStart = colorStartValue;
                output.colorEnd = colorEndValue;
            }
        }

        const [hasOffsetStart, offsetStartValue] = node.lookup_double(
            `${elementName}-offset-start`, false);
        if (hasOffsetStart)
            output.offsetStart = offsetStartValue;

        const [hasOffsetEnd, offsetEndValue] = node.lookup_double(
            `${elementName}-offset-end`, false);
        if (hasOffsetEnd)
            output.offsetEnd = offsetEndValue;

        return output;
    }

    _readElementData(node, elementName, defaultValues) {
        return {
            background: this._readGradientData(
                node, `${elementName}-background`, defaultValues.background),
            border: this._readGradientData(
                node, `${elementName}-border`, defaultValues.border),
            lineWidth: this._readThemeDoubleValue(
                node, `${elementName}-line-width`, defaultValues.lineWidth ?? 1.0),
        };
    }

    _readProgressTheme(node) {
        const readVal = name => this._readThemeDoubleValue(node, `-progress-bar-${name}`);
        return {
            topOffset: readVal('top-offset') ?? null,
            horizontalPadding: readVal('horizontal-padding') ?? 0.05,
            verticalPadding: readVal('vertical-padding') ?? 0.05,
            heightFactor: readVal('height-factor') ?? 0.20,
            valign: readVal('valign') ?? 1,
            track: this._readElementData(
                node, '-progress-bar-track', UnityIndicator.defaultProgressBarTrack),
            bar: this._readElementData(
                node, '-progress-bar', UnityIndicator.defaultProgressBar),
        };
    }

    setProgress(progress) {
        if (progress < 0) {
            this._hideProgressOverlay();
        } else {
            this._progress = Math.min(progress, 1.0);
            this._showProgressOverlay();
        }
        this._updateAccessibleName();
    }

    setUrgent(urgent) {
        const effectiveUrgent = urgent &&
            !Docking.DockManager.getDefault().notificationsMonitor.dndMode;
        if (effectiveUrgent || this._isUrgent !== undefined)
            this._source.urgent = effectiveUrgent;

        if (effectiveUrgent)
            this._isUrgent = effectiveUrgent;
        else
            delete this._isUrgent;

        this._updateAccessibleName();
    }

    setUpdating(updating) {
        this._source.updating = updating;
    }

    _updateIconStyle() {
        const opacity = this._readThemeDoubleValue(
            this._source.get_theme_node(), 'opacity') ?? (this._source.updating ? 0.5 : 1);
        const targetOpacity = Math.round(255 * opacity);
        // Never unhide the in-dock icon while its magnified floating clone is active.
        if (this._source._floatLayer?.visible) {
            if (this._source._floatClone)
                this._source._floatClone.opacity = targetOpacity;
            return;
        }
        this._source.icon.set_opacity(targetOpacity);
    }
}

// Module-level dominant-color palette cache & in-flight async deduplication.
const iconCacheMap = new Map();
const pendingExtractions = new Map();
const MAX_CACHED_ITEMS = 1000;
const BATCH_SIZE_TO_DELETE = 50;

/**
 * Clear cached dominant-color palettes (called on icon-theme changes or teardown).
 */
export function clearDominantColorCache() {
    iconCacheMap.clear();
    pendingExtractions.clear();
}

function storePalette(appId, palette) {
    if (iconCacheMap.size >= MAX_CACHED_ITEMS) {
        let ctr = 0;
        for (const key of iconCacheMap.keys()) {
            if (++ctr > BATCH_SIZE_TO_DELETE)
                break;
            iconCacheMap.delete(key);
        }
    }
    iconCacheMap.set(appId, palette);
}

function finishExtraction(appId, pixBuf) {
    const callbacks = pendingExtractions.get(appId);
    pendingExtractions.delete(appId);
    let palette = null;
    if (pixBuf) {
        palette = extractDominantColorFromPixels({
            pixels: pixBuf.get_pixels(),
            width: pixBuf.get_width(),
            height: pixBuf.get_height(),
            nChannels: pixBuf.get_n_channels(),
            rowstride: pixBuf.get_rowstride(),
        });
    }
    // A failure is cached too: an indicator asks again on every paint.
    storePalette(appId, palette);
    if (!callbacks)
        return;
    for (const cb of callbacks) {
        try {
            cb(palette);
        } catch {
            // Ignore destroyed caller callbacks.
        }
    }
}

/**
 * Asynchronous, zero-blocking dominant color extractor using St.IconInfo and
 * GdkPixbuf async streams with shared per-app deduplication.
 */
class DominantColorExtractor {
    constructor(app) {
        this._app = app;
        this._cancellable = null;
        this._destroyed = false;
    }

    cancel() {
        this._destroyed = true;
        this._cancellable?.cancel();
        this._cancellable = null;
    }

    _resolveGIcon() {
        const direct = this._app?.get_app_info?.()?.get_icon?.();
        if (direct)
            return direct;
        const iconActor = this._app?.create_icon_texture?.(16);
        if (iconActor instanceof St.Icon) {
            const gicon = iconActor.get_gicon();
            iconActor.destroy();
            return gicon;
        }
        iconActor?.destroy?.();
        return null;
    }

    getColorPalette(onReady = null) {
        const appId = this._app?.get_id?.();
        if (!appId)
            return null;

        if (iconCacheMap.has(appId))
            return iconCacheMap.get(appId);

        const wrappedCb = onReady
            ? palette => {
                if (!this._destroyed)
                    onReady(palette);
            }
            : null;

        const existing = pendingExtractions.get(appId);
        if (existing) {
            if (wrappedCb)
                existing.push(wrappedCb);
            return null;
        }

        const callbacks = wrappedCb ? [wrappedCb] : [];
        pendingExtractions.set(appId, callbacks);
        this._startAsyncLoad(appId);
        return null;
    }

    _startAsyncLoad(appId) {
        const gicon = this._resolveGIcon();
        if (!gicon) {
            finishExtraction(appId, null);
            return;
        }

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        try {
            if (gicon instanceof Gio.FileIcon) {
                const file = gicon.get_file();
                file.read_async(0, cancellable, (src, res) => {
                    try {
                        const stream = src.read_finish(res);
                        GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_p, pRes) => {
                            try {
                                finishExtraction(appId, GdkPixbuf.Pixbuf.new_from_stream_finish(pRes));
                            } catch {
                                finishExtraction(appId, null);
                            }
                        });
                    } catch {
                        finishExtraction(appId, null);
                    }
                });
                return;
            }

            if (gicon instanceof Gio.ThemedIcon) {
                const themeLoader = Docking.DockManager.iconTheme;
                const iconInfo = themeLoader?.choose_icon(
                    gicon.get_names(), DOMINANT_COLOR_ICON_SIZE, 0);
                if (!iconInfo) {
                    finishExtraction(appId, null);
                    return;
                }
                iconInfo.load_icon_async(cancellable, (src, res) => {
                    try {
                        finishExtraction(appId, src.load_icon_finish(res));
                    } catch {
                        finishExtraction(appId, null);
                    }
                });
                return;
            }

            if (typeof gicon.load_async === 'function') {
                gicon.load_async(DOMINANT_COLOR_ICON_SIZE, cancellable, (src, res) => {
                    try {
                        const [stream] = src.load_finish(res);
                        GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_p, pRes) => {
                            try {
                                finishExtraction(appId, GdkPixbuf.Pixbuf.new_from_stream_finish(pRes));
                            } catch {
                                finishExtraction(appId, null);
                            }
                        });
                    } catch {
                        finishExtraction(appId, null);
                    }
                });
                return;
            }
        } catch {
            // Fall through to clean null resolution.
        }

        finishExtraction(appId, null);
    }
}
