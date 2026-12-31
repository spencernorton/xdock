// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    Cogl,
    GObject,
    St,
} from './dependencies/gi.js';

import {animationsEnabled} from './animationSettings.js';
import {
    MAX_WINDOWS_CLASSES,
    RunningIndicatorStyle,
    computeDotGeometry,
    computeProgressBarGeometry,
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

const DOT_GLSL_DECL = `
uniform float u_w;
uniform float u_h;
uniform float u_aa;
uniform float u_opacity;
uniform float u_border_w;
uniform vec4 u_fill;
uniform vec4 u_border;
uniform vec3 u_dot;
`;

const DOT_GLSL_BODY = `
vec2 pos = cogl_tex_coord_in[0].st * vec2(u_w, u_h);
float aa = max(u_aa, 0.35);
float half_bw = u_border_w * 0.5;
float sd = length(pos - u_dot.xy) - u_dot.z;
float outer_cov = 1.0 - smoothstep(half_bw - aa, half_bw + aa, sd);
float fill_cov = 1.0 - smoothstep(-aa, aa, sd);
vec4 fill_pm = vec4(u_fill.rgb * u_fill.a, u_fill.a);
vec4 border_pm = vec4(u_border.rgb * u_border.a, u_border.a);
vec4 col = (half_bw > 0.001) ? mix(border_pm, fill_pm, fill_cov) : fill_pm;
cogl_color_out = col * outer_cov * u_opacity;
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
let sharedTemplates = null;

function copyPipeline(context, name) {
    if (sharedContext !== context) {
        const white = Cogl.Texture2D.new_from_data(context, 1, 1,
            Cogl.PixelFormat.RGBA_8888_PRE, 4, new Uint8Array([255, 255, 255, 255]));
        const makeTemplate = (decl, body) => {
            const pipeline = Cogl.Pipeline.new(context);
            pipeline.set_layer_texture(0, white);
            pipeline.set_layer_filters(0, Cogl.PipelineFilter.NEAREST, Cogl.PipelineFilter.NEAREST);
            const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, null);
            snippet.set_replace(body);
            pipeline.add_snippet(snippet);
            return pipeline;
        };
        sharedTemplates = {
            dot: makeTemplate(DOT_GLSL_DECL, DOT_GLSL_BODY),
            progress: makeTemplate(PROGRESS_GLSL_DECL, PROGRESS_GLSL_BODY),
        };
        sharedContext = context;
    }
    return sharedTemplates[name].copy();
}

/**
 * Paints one horizontal band of an actor with a shader. The uniforms are sent
 * again only after they changed.
 */
class BandPainter {
    constructor(actor, shader) {
        this._actor = actor;
        this._shader = shader;
        this._values = new Map();
    }

    paint(node, paintContext, uniforms, top, bottom) {
        const context = paintContext.get_framebuffer?.()?.get_context?.();
        if (!context || bottom <= top)
            return;
        if (this._context !== context) {
            this._context = context;
            this._pipeline = copyPipeline(context, this._shader);
            this._values.clear();
        }

        const actor = this._actor;
        const {width, height} = actor;
        const all = {
            u_w: width,
            u_h: height,
            u_aa: 0.65 / Math.max(actor.get_resource_scale?.() || 1, 1),
            u_opacity: actor.get_paint_opacity() / 255,
            ...uniforms,
        };
        for (const [name, value] of Object.entries(all)) {
            const key = String(value);
            if (this._values.get(name) === key)
                continue;
            this._values.set(name, key);
            const location = this._pipeline.get_uniform_location(name);
            if (location < 0)
                continue;
            if (Array.isArray(value))
                this._pipeline.set_uniform_float(location, value.length, 1, value);
            else
                this._pipeline.set_uniform_1f(location, value);
        }

        const pNode = new Clutter.PipelineNode(this._pipeline);
        pNode.set_name(actor.constructor.name);
        pNode.add_texture_rectangle(
            new Clutter.ActorBox({x1: 0, y1: top, x2: width, y2: bottom}),
            0, top / height, 1, bottom / height);
        node.add_child(pNode);
    }
}

function colorToRgba(color) {
    return [color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255];
}

// An app that runs without a window has a smaller, fainter dot.
const QUIET_SCALE = 0.7;
const QUIET_OPACITY = 0.45;

const hasDot = source => Boolean(source.running || source.backgroundRunning);
const isQuiet = source => Boolean(source.backgroundRunning && !source.running);

/**
 * The running dot: drawn on the GPU without a surface of its own.
 */
const DotActor = GObject.registerClass({
    GTypeName: 'XDockDotActor',
}, class DotActor extends Clutter.Actor {
    _init(source, side) {
        super._init({
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._source = source;
        this._side = side;
        this._horizontal = side === St.Side.TOP || side === St.Side.BOTTOM;
        this._painter = new BandPainter(this, 'dot');
        this._style = null;
        source._dot.connectObject('style-changed', () => {
            if (hasDot(source)) {
                this._style = null;
                this.queue_redraw();
            }
        }, this);
    }

    // Never intercept pointer picking or DND targets.
    vfunc_pick(_pickContext) {}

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

    vfunc_paint_node(node, paintContext) {
        const {width, height} = this;
        if (!this.mapped || width < 2 || height < 2 || this.get_paint_opacity() <= 1)
            return;

        // An app that stopped keeps the look it had while the dot fades out.
        if (!this._style || (hasDot(this._source) && this._quiet !== isQuiet(this._source))) {
            const themeNode = this._source._dot.get_theme_node();
            this._quiet = isQuiet(this._source);
            this._style = {
                u_border_w: themeNode.get_border_width(this._side),
                u_fill: colorToRgba(themeNode.get_background_color()),
                u_border: colorToRgba(themeNode.get_border_color(this._side)),
            };
            if (this._quiet) {
                this._style.u_fill[3] *= QUIET_OPACITY;
                this._style.u_border[3] *= QUIET_OPACITY;
            }
        }

        if (!this._style.u_dot || width !== this._width || height !== this._height) {
            this._width = width;
            this._height = height;
            const {cx, cy, radius, bandTop, bandBottom} =
                computeDotGeometry(width, height, this._style.u_border_w);
            this._style.u_dot = [cx, cy, this._quiet ? radius * QUIET_SCALE : radius];
            this._top = bandTop;
            this._bottom = bandBottom;
        }
        this._painter.paint(node, paintContext, this._style, this._top, this._bottom);
    }
});

/**
 * GPU progress bar of UnityIndicator. Its look comes from the theme
 * (`-progress-bar-*`), read again when the style changes.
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
        this._progress = 0;
        this._painter = new BandPainter(this, 'progress');
        this._themeCache = null;
        this._readStyle = readStyle;
        this.connect('style-changed', () => (this._themeCache = null));
    }

    vfunc_pick(_pickContext) {}

    setProgress(progress) {
        const clamped = Math.min(1, Math.max(0, progress));
        if (Math.abs(clamped - this._progress) < 0.0005)
            return;
        this._progress = clamped;
        this.queue_redraw();
    }

    vfunc_paint_node(node, paintContext) {
        const {width, height} = this;
        if (!this.mapped || !this._source.icon || width < 4 || height < 4 ||
            this.get_paint_opacity() <= 1)
            return;

        const {iconSize} = this._source.icon;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        const progress = this._progress;
        const cache = this._themeCache ??= this._readStyle(this.get_theme_node());
        if (width !== cache.width || height !== cache.height || iconSize !== cache.iconSize ||
            scaleFactor !== cache.scaleFactor || rtl !== cache.rtl || progress !== cache.progress) {
            Object.assign(cache, {width, height, iconSize, scaleFactor, rtl, progress});
            const {track, bar} = computeProgressBarGeometry({...cache, theme: cache.layout});
            const rect = r => [r.x, r.y, r.width, r.height];
            const pad = Math.ceil(track.lineWidth) + 2;
            cache.top = Math.max(0, Math.floor(track.y - pad));
            cache.bottom = Math.min(height, Math.ceil(track.y + track.height + pad));
            Object.assign(cache.uniforms, {
                u_track_rect: rect(track),
                u_track_bw: track.lineWidth,
                u_bar_rect: rect(bar),
                u_bar_bw: bar.lineWidth,
            });
        }
        this._painter.paint(node, paintContext, cache.uniforms, cache.top, cache.bottom);
    }
});

/*
 * Main indicator composite coordinating running lights, notification/trash badges,
 * and Unity progress overlays.
 */
export class AppIconIndicator {
    constructor(source) {
        this._indicators = [];
        const {settings} = Docking.DockManager;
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

        this._indicators.push(settings.runningIndicatorStyle === RunningIndicatorStyle.DOT
            ? new RunningIndicatorDot(source) : new RunningIndicatorDefault(source));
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
    constructor(source) {
        super(source);

        this._signalsHandler.add(this._source, 'notify::running', () => this.update());
        this._signalsHandler.add(this._source, 'notify::windows-count',
            () => this._updateCounterClass());
        this.update();
    }

    update() {
        this._updateCounterClass();
        this._source._dot.visible = hasDot(this._source);
    }

    _updateCounterClass() {
        const number = Math.min(this._source.windowsCount, MAX_WINDOWS_CLASSES);
        for (let i = 1; i <= MAX_WINDOWS_CLASSES; i++) {
            const className = `running${i}`;
            if (i !== number)
                this._source.remove_style_class_name(className);
            else
                this._source.add_style_class_name(className);
        }
    }
}

class RunningIndicatorDefault extends RunningIndicatorBase {
    constructor(source) {
        super(source);
        this._source.add_style_class_name('default');
    }

    update() {
        super.update();
        const {_dot} = this._source;
        const quiet = isQuiet(this._source);
        _dot.set_pivot_point(0.5, 0.5);
        _dot.opacity = quiet ? Math.round(255 * QUIET_OPACITY) : 255;
        _dot.set_scale(quiet ? QUIET_SCALE : 1, quiet ? QUIET_SCALE : 1);
    }

    destroy() {
        this._source.remove_style_class_name('default');
        super.destroy();
    }
}

class RunningIndicatorDot extends RunningIndicatorBase {
    constructor(source) {
        super(source);

        this._source._dot.opacity = 0;

        const side = Utils.getPosition();
        this._area = new DotActor(source, side);
        this._area.set_pivot_point(0.5, 0.5);
        this._area.rotation_angle_z = {
            [St.Side.TOP]: 180,
            [St.Side.LEFT]: 90,
            [St.Side.RIGHT]: -90,
        }[side] ?? 0;
        this._source._iconContainer.add_child(this._area);

        // Seed from live state so already-running apps show immediately.
        this._indicatorVisible = hasDot(this._source);
        this._area.visible = this._indicatorVisible;
    }

    update() {
        super.update();
        if (!this._area)
            return;

        const running = hasDot(this._source);
        const transition = Motion.planIndicatorTransition({
            wasVisible: this._indicatorVisible,
            running,
        });
        this._indicatorVisible = running;

        if (transition === Motion.IndicatorTransition.REPAINT) {
            this._area.queue_redraw();
            return;
        }

        this._area.remove_all_transitions();

        const duration = animationsEnabled() ? INDICATOR_FADE_TIME : 0;
        if (transition === Motion.IndicatorTransition.REVEAL) {
            this._area.visible = true;
            this._area.opacity = 0;
            this._area.ease({
                opacity: 255,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            return;
        }

        this._area.ease({
            opacity: 0,
            duration,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            onComplete: () => {
                if (this._area && !this._indicatorVisible)
                    this._area.visible = false;
            },
        });
    }

    destroy() {
        this._area.destroy();
        this._area = null;
        this._source._dot.opacity = 255;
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
 * Unity-like notification badge and progress overlay.
 */
class UnityIndicator extends IndicatorBase {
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

    _readProgressTheme(node) {
        const layout = {};
        for (const [key, name] of [
            ['topOffset', 'top-offset'],
            ['horizontalPadding', 'horizontal-padding'],
            ['verticalPadding', 'vertical-padding'],
            ['heightFactor', 'height-factor'],
            ['valign', 'valign'],
            ['trackLineWidth', 'track-line-width'],
            ['barLineWidth', 'line-width'],
        ])
            layout[key] = this._readThemeDoubleValue(node, `-progress-bar-${name}`);

        const uniforms = {};
        for (const [uniform, name, defaults] of [
            ['u_track_bg', 'track-background', UnityIndicator.defaultProgressBarTrack.background],
            ['u_track_bd', 'track-border', UnityIndicator.defaultProgressBarTrack.border],
            ['u_bar_bg', 'background', UnityIndicator.defaultProgressBar.background],
            ['u_bar_bd', 'border', UnityIndicator.defaultProgressBar.border],
        ]) {
            const data = this._readGradientData(node, `-progress-bar-${name}`, defaults);
            uniforms[`${uniform}0`] = colorToRgba(data.colorStart);
            uniforms[`${uniform}1`] = colorToRgba(data.colorEnd ?? data.colorStart);
            uniforms[`${uniform}_off`] = [data.offsetStart, data.offsetEnd];
        }
        return {layout, uniforms};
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
