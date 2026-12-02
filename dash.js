// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    GLib,
    GObject,
    Meta,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    AppDisplay,
    AppFavorites,
    Dash,
    DND,
    Main,
    Overview,
} from './dependencies/shell/ui.js';

import {
    Config,
    Util,
} from './dependencies/shell/misc.js';

import {
    AppIcons,
    AppLauncher,
    Docking,
    Theming,
    Utils,
} from './imports.js';

import {animationsEnabled} from './animationSettings.js';
import {IconAnimator} from './iconAnimator.js';
import {IconDropAnimation} from './iconDropAnimation.js';
import {SlotKind, StripStore} from './stripStore.js';

const DASH_ANIMATION_TIME = Dash.DASH_ANIMATION_TIME ?? 200;
const DASH_ITEM_HOVER_TIMEOUT = Dash.DASH_ITEM_HOVER_TIMEOUT ?? 300;
const OVERVIEW_ANIMATION_TIME = Overview.ANIMATION_TIME ?? 250;
// `Util` binds misc/util.js, which has never exported SCROLL_TIME -- the value
// lives as a non-exported const in misc/animationUtils.js. Reading it off the
// namespace yields undefined, and `ease()` floors an undefined duration to 0,
// so the scroll became a hard jump with the easing mode silently discarded.
const SCROLL_TIME = Util.SCROLL_TIME ?? 100;
const DASH_VISIBILITY_TIMEOUT = 3;

const Labels = Object.freeze({
    SHOW_MOUNTS: Symbol('show-mounts'),
    FIRST_LAST_CHILD_WORKAROUND: Symbol('first-last-child-workaround'),
});

/**
 * Resolve a Shell.App from a DND drag source without calling private
 * Dash.Dash static helpers.
 *
 * @param {*} source DND drag source actor or delegate
 * @returns {Shell.App|null}
 */
function getAppFromSource(source) {
    if (source instanceof AppDisplay.AppIcon)
        return source.app;
    return null;
}

/**
 * Lightweight per-slot container preserving St.Widget accessibility, keyboard
 * focus, BoxPointer anchoring, and hover labels while delegating all strip
 * positioning and scaling to DockStripLayout + StripStore.
 */
const DockDashItemContainer = GObject.registerClass(
class DockDashItemContainer extends Dash.DashItemContainer {
    _init(position) {
        super._init();

        // DashItemContainer initializes at scale 0 / opacity 0 for Shell's own
        // show() tween. StripStore's presence spring drives entry and exit
        // continuously instead, so containers start neutral.
        this.set({
            scale_x: 1,
            scale_y: 1,
            opacity: 255,
        });

        Utils.deferActorDestroy(this.label);
        this.label?.add_style_class_name(Theming.PositionStyleClass[position]);
        if (Docking.DockManager.settings.customThemeShrink)
            this.label?.add_style_class_name('shrink');
        AppIcons.trackItemDestroyed(this);
        this._magnifyScale = 1;
        this._stripPresence = 1;
        this._magnifyHorizontal = position === St.Side.TOP || position === St.Side.BOTTOM;
        this._lastLabelX = NaN;
        this._lastLabelY = NaN;
    }

    setMagnifyScale(scale) {
        const quantized = Math.round(scale * 1000) / 1000;
        if (quantized === this._magnifyScale)
            return;
        this._magnifyScale = quantized;
        this.child?.setMagnifyScale?.(quantized);
        this.queue_relayout();
    }

    setStripPresence(presence) {
        const clamped = Math.min(1, Math.max(0, presence));
        if (Math.abs(clamped - this._stripPresence) < 0.0005)
            return;
        this._stripPresence = clamped;
        this.opacity = Math.round(255 * clamped);
        if (this.child) {
            const s = clamped >= 0.999 ? 1 : Math.max(0.01, clamped);
            this.child.set_pivot_point(0.5, 0.5);
            this.child.set_scale(s, s);
        }
        this.queue_relayout();
    }

    vfunc_get_preferred_width(forHeight) {
        const [min, nat] = super.vfunc_get_preferred_width(forHeight);
        const factor = this._magnifyHorizontal
            ? this._magnifyScale * this._stripPresence : 1;
        return factor !== 1 ? [min * factor, nat * factor] : [min, nat];
    }

    vfunc_get_preferred_height(forWidth) {
        const [min, nat] = super.vfunc_get_preferred_height(forWidth);
        const factor = !this._magnifyHorizontal
            ? this._magnifyScale * this._stripPresence : 1;
        return factor !== 1 ? [min * factor, nat * factor] : [min, nat];
    }

    getRestAxisMetrics(isHorizontal, ensureStyle = true) {
        if (ensureStyle) {
            this.ensure_style();
            this.child?.ensure_style?.();
        }
        const [, nat] = isHorizontal
            ? super.vfunc_get_preferred_width(-1)
            : super.vfunc_get_preferred_height(-1);
        const marginStart = isHorizontal ? this.margin_left : this.margin_top;
        const marginEnd = isHorizontal ? this.margin_right : this.margin_bottom;
        return {
            restSize: nat > 0 ? nat : 0,
            marginStart: marginStart > 0 ? marginStart : 0,
            marginEnd: marginEnd > 0 ? marginEnd : 0,
        };
    }

    getMagnifyAxisCenter() {
        const actor = this.child?.icon?._iconBin ?? this;
        const [x, y] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        return this._magnifyHorizontal ? x + width / 2 : y + height / 2;
    }

    setMagnifyTranslation(value) {
        if (this._magnifyHorizontal) {
            if (this.translation_x === value)
                return;
            this.translation_x = value;
        } else {
            if (this.translation_y === value)
                return;
            this.translation_y = value;
        }
        this.child?.syncFloatFromStrip?.();
        if (this.label?.visible)
            this.syncLabelPosition();
    }

    showLabel() {
        return AppIcons.itemShowLabel.call(this);
    }

    hideLabel() {
        this._lastLabelX = NaN;
        this._lastLabelY = NaN;
        super.hideLabel();
    }

    // Keeps a showing label on the magnified icon as it grows, shrinks and
    // is pushed along by its neighbours.
    syncLabelPosition() {
        if (this._itemDestroyed || !this.label?.visible || !this._labelText || !this.has_allocation() ||
            !this.label.get_stage())
            return;
        const [x, y] = AppIcons.itemPlaceLabel.call(this);
        if (x === this._lastLabelX && y === this._lastLabelY)
            return;
        this._lastLabelX = x;
        this._lastLabelY = y;
        this.label.set_position(x, y);
    }

    show(_animate) {
        if (this.child == null)
            return;
        this.set_scale(1, 1);
        this.opacity = Math.round(255 * this._stripPresence);
    }
});

/**
 * Single-pass O(N) Clutter.LayoutManager for the dock icon strip.
 *
 * Replaces St.BoxLayout on the strip so magnification scales, slot enter/exit
 * presence, and virtual drag-insertion gaps are allocated directly from
 * StripStore's unified 1D layout without Dash.Dash placeholders or BoxLayout
 * size-request feedback loops.
 */
const DockStripLayout = GObject.registerClass(
class DockStripLayout extends Clutter.LayoutManager {
    _init(dash) {
        super._init();
        this._dash = dash;
    }

    vfunc_get_preferred_width(container, forHeight) {
        if (!container.get_stage())
            return [0, 0];

        if (this._dash._isHorizontal) {
            const total = Math.ceil(this._dash._getPreferredStripAxisLength());
            return [0, total];
        }

        let minW = 0;
        let natW = 0;
        for (const child of container.get_children()) {
            if (!child.visible)
                continue;
            const [cMin, cNat] = child.get_preferred_width(forHeight);
            if (cMin > minW)
                minW = cMin;
            if (cNat > natW)
                natW = cNat;
        }
        return [minW, natW];
    }

    vfunc_get_preferred_height(container, forWidth) {
        if (!container.get_stage())
            return [0, 0];

        if (!this._dash._isHorizontal) {
            const total = Math.ceil(this._dash._getPreferredStripAxisLength());
            return [0, total];
        }

        let minH = 0;
        let natH = 0;
        for (const child of container.get_children()) {
            if (!child.visible)
                continue;
            const [cMin, cNat] = child.get_preferred_height(forWidth);
            if (cMin > minH)
                minH = cMin;
            if (cNat > natH)
                natH = cNat;
        }
        return [minH, natH];
    }

    vfunc_allocate(container, box) {
        const dash = this._dash;
        const layout = dash._ensureStripLayout();
        const isHorizontal = dash._isHorizontal;
        const availW = Math.max(0, box.get_width());
        const availH = Math.max(0, box.get_height());
        const availAxis = isHorizontal ? availW : availH;
        const anchor = dash._getStripAnchor();
        const baseOffset = Math.max(0, availAxis - layout.liveTotal) * anchor;

        for (let i = 0; i < dash._store.slots.length; i++) {
            const slot = dash._store.slots[i];
            const item = layout.items[i];
            const actor = slot.meta?.actor;
            if (!actor || !actor.visible || !item)
                continue;

            const mStart = (item.marginStart ?? 0) * item.presence;
            const mEnd = (item.marginEnd ?? 0) * item.presence;
            const start = baseOffset + item.x - mStart;
            const end = baseOffset + item.x + item.allocSize + mEnd;
            const a1 = Math.round(start);
            const a2 = Math.max(a1, Math.round(end));
            const span = a2 - a1;

            if (isHorizontal) {
                actor.allocate_available_size(
                    box.x1 + a1, box.y1, span, availH);
            } else {
                actor.allocate_available_size(
                    box.x1, box.y1 + a1, availW, span);
            }
        }

        dash._syncStripSubpixels(layout, box, baseOffset);
    }
});

const DockStripActor = GObject.registerClass(
class DockStripActor extends St.Widget {
    _init(dash) {
        super._init({
            clip_to_allocation: false,
            layout_manager: new DockStripLayout(dash),
        });
        this._delegate = dash;
    }
});

const baseIconSizes = [16, 22, 24, 32, 48, 64, 96, 128];

/**
 * Self-contained dock dash backed by StripStore + DockStripLayout.
 *
 * Owns its icon strip, pluggable slots, spring-driven magnification, virtual
 * drag-and-drop insertion gap, and hover labels directly with zero delegation
 * to GNOME Shell's private Dash.Dash.prototype methods.
 */
export const DockDash = GObject.registerClass({
    Properties: {
        'requires-visibility': GObject.ParamSpec.boolean(
            'requires-visibility', 'requires-visibility', 'requires-visibility',
            GObject.ParamFlags.READWRITE,
            false),
        'max-width': GObject.ParamSpec.int(
            'max-width', 'max-width', 'max-width',
            GObject.ParamFlags.READWRITE,
            -1, GLib.MAXINT32, -1),
        'max-height': GObject.ParamSpec.int(
            'max-height', 'max-height', 'max-height',
            GObject.ParamFlags.READWRITE,
            -1, GLib.MAXINT32, -1),
    },
    Signals: {
        'menu-opened': {},
        'menu-closed': {},
        'icon-size-changed': {},
    },
}, class DockDash extends St.Widget {
    _init(monitorIndex) {
        super._init({
            name: 'dash',
            offscreen_redirect: Clutter.OffscreenRedirect.ALWAYS,
            layout_manager: new Clutter.BinLayout(),
        });

        this._maxWidth = -1;
        this._maxHeight = -1;
        this.iconSize = Docking.DockManager.settings.dashMaxIconSize;
        this._availableIconSizes = baseIconSizes;
        this._shownInitially = false;
        this._initializeIconSize(this.iconSize);
        this._signalsHandler = new Utils.GlobalSignalsHandler(this);

        this._separator = null;
        this._monitorIndex = monitorIndex;
        this._position = Utils.getPosition();
        this._isHorizontal = (this._position === St.Side.TOP) ||
                               (this._position === St.Side.BOTTOM);

        // Unified pure strip state store & frame engine.
        this._store = new StripStore();
        this._currentLayout = null;
        this._stripTimeline = null;
        this._stripStartedAt = 0;
        this._magnifyTimelineActivated = false;
        this._lastStepLayoutWidth = -1;

        this._iconDrop = new IconDropAnimation();
        this._dropAppId = null;
        this._dragMonitor = null;
        this._dragCancelled = false;
        this._dragSourceFavIndex = -1;

        this._magnifyVisible = false;
        this._magnifyCursorTracker = null;
        this._magnifyCursorId = 0;
        this._magnifyStageX = NaN;
        this._magnifyStageY = NaN;
        this._magnifyReleases = new Map();
        this._anchorOrigin = NaN;
        this._anchorRestTotal = 0;
        this._anchorAcrossStart = NaN;
        this._anchorAcrossSize = 0;
        this._anchorOutside = 0;
        this._anchorPitch = 0;
        this._restOriginValid = false;

        this._showLabelTimeoutId = 0;
        this._resetHoverTimeoutId = 0;
        this._labelShowing = false;

        const orientation = this._isHorizontal
            ? Clutter.Orientation.HORIZONTAL : Clutter.Orientation.VERTICAL;
        this._dashContainer = new St.BoxLayout({
            name: 'xdockDashContainer',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            orientation,
            y_expand: this._isHorizontal,
            x_expand: !this._isHorizontal,
        });

        this._scrollView = new Utils.DockScrollView({
            name: 'xdockDashScrollview',
            hscrollbar_policy: this._isHorizontal ? St.PolicyType.EXTERNAL : St.PolicyType.NEVER,
            vscrollbar_policy: this._isHorizontal ? St.PolicyType.NEVER : St.PolicyType.EXTERNAL,
            x_expand: this._isHorizontal,
            y_expand: !this._isHorizontal,
            enable_mouse_scrolling: false,
        });

        this._scrollView.connect('scroll-event', this._onScrollEvent.bind(this));

        this._boxContainer = new St.BoxLayout({
            name: 'xdockBoxContainer',
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            orientation,
        });
        this._boxContainer.add_style_class_name(Theming.PositionStyleClass[this._position]);

        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        this._box = new DockStripActor(this);
        this._box.set({
            x_align: rtl ? Clutter.ActorAlign.END : Clutter.ActorAlign.START,
            y_align: this._isHorizontal ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
            y_expand: !this._isHorizontal,
            x_expand: this._isHorizontal,
        });
        this._boxContainer.add_child(this._box);
        Utils.addActor(this._scrollView, this._boxContainer);
        this._dashContainer.add_child(this._scrollView);

        this._showAppsIcon = new AppIcons.DockShowAppsIcon(this._position);
        this._showAppsIcon.show(false);
        this._showAppsIcon.icon.setIconSize(this.iconSize);
        this._showAppsIcon.x_expand = false;
        this._showAppsIcon.y_expand = false;
        this.showAppsButton.connect('notify::hover', a => {
            if (this._showAppsIcon.get_parent() === this._boxContainer)
                this._ensureItemVisibility(a);
        });
        if (!this._isHorizontal)
            this._showAppsIcon.y_align = Clutter.ActorAlign.START;
        this._hookUpLabel(this._showAppsIcon, this._showAppsIcon);
        this._showAppsIcon.connect('menu-state-changed', (_icon, opened) => {
            this._itemMenuStateChanged(this._showAppsIcon, opened);
        });
        this.updateShowAppsButton();

        this._background = new St.Widget({
            style_class: 'dash-background',
            y_expand: this._isHorizontal,
            x_expand: !this._isHorizontal,
        });

        const sizerBox = new Clutter.Actor();
        sizerBox.add_constraint(new Clutter.BindConstraint({
            source: this._isHorizontal ? this._showAppsIcon.icon : this._dashContainer,
            coordinate: Clutter.BindCoordinate.HEIGHT,
        }));
        sizerBox.add_constraint(new Clutter.BindConstraint({
            source: this._isHorizontal ? this._dashContainer : this._showAppsIcon.icon,
            coordinate: Clutter.BindCoordinate.WIDTH,
        }));
        this._background.add_child(sizerBox);

        this.add_child(this._background);
        this.add_child(this._dashContainer);

        this._workId = Main.initializeDeferredWork(this._box, this._redisplay.bind(this));

        this._appSystem = Shell.AppSystem.get_default();
        this.iconAnimator = new IconAnimator(this);

        this._signalsHandler.add([
            this._appSystem,
            'installed-changed',
            () => {
                AppFavorites.getAppFavorites().reload();
                for (const slot of this._store.slots) {
                    if (slot.removing || slot.kind === SlotKind.SEPARATOR)
                        continue;
                    const actor = slot.meta?.actor;
                    const app = slot.meta?.app;
                    if (actor && !actor._itemDestroyed) {
                        actor.child?.icon?.update?.();
                        if (app?.get_name)
                            actor.setLabelText?.(app.get_name());
                    }
                }
                this._queueRedisplay();
            },
        ], [
            AppFavorites.getAppFavorites(),
            'changed',
            this._queueRedisplay.bind(this),
        ], [
            this._appSystem,
            'app-state-changed',
            this._queueRedisplay.bind(this),
        ], [
            Main.overview,
            'item-drag-begin',
            this._onItemDragBegin.bind(this),
        ], [
            Main.overview,
            'item-drag-end',
            this._onItemDragEnd.bind(this),
        ], [
            Main.overview,
            'item-drag-cancelled',
            this._onItemDragCancelled.bind(this),
        ], [
            Main.overview,
            'window-drag-begin',
            this._onWindowDragBegin.bind(this),
        ], [
            Main.overview,
            'window-drag-cancelled',
            this._onWindowDragEnd.bind(this),
        ], [
            Main.overview,
            'window-drag-end',
            this._onWindowDragEnd.bind(this),
        ]);

        this.connect('destroy', this._onDestroy.bind(this));
        this._signalsHandler.add(Docking.DockManager.settings, 'changed::magnify-icons',
            () => {
                this._syncMagnify();
                this._queueRedisplay();
            });
        this._signalsHandler.add(Docking.DockManager.settings, 'changed::icon-size-fixed',
            () => {
                this._syncMagnify();
                this._queueRedisplay();
            });
        this._signalsHandler.add(Docking.DockManager.settings, 'changed::magnify-max-scale',
            () => {
                this._resetMagnify();
                this._queueRedisplay();
            });
        this._signalsHandler.add(Docking.DockManager.settings, 'changed::magnify-range-factor',
            () => {
                this.invalidateMagnifyGeometry();
                this._queueRedisplay();
            });
        this.connect('notify::mapped', () => this._syncMagnify());
        this._box.connectObject('notify::allocation', () => {
            if (this._store.influence.value === 0 && !this._stripTimeline?.is_playing())
                this._restOriginValid = false;
        }, this);
    }

    // Public extensible SlotProvider API for future dock slot types.
    registerSlotProvider(provider) {
        this._store.registerSlotProvider(provider);
        this._queueRedisplay();
    }

    unregisterSlotProvider(providerId) {
        this._store.unregisterSlotProvider(providerId);
        this._queueRedisplay();
    }

    get isMagnifying() {
        return this._store.influence.value > 0 || Boolean(this._stripTimeline?.is_playing());
    }

    // Compatibility getters for existing diagnostics & native test suites.
    get _magnifyInfluence() {
        return this._store.influence.value;
    }

    get _magnifyTimeline() {
        return this._magnifyTimelineActivated ? this._stripTimeline : null;
    }

    get _magnifyRebasing() {
        return false;
    }

    get _magnifyLayoutId() {
        return 0;
    }

    get _dragPlaceholder() {
        return this._store.dropGapIndex >= 0
            ? {index: this._store.dropGapIndex, width: this._store.dropGapWidth.value}
            : null;
    }

    get _dragPlaceholderPos() {
        return this._store.dropGapIndex;
    }

    get _magnifyRest() {
        if (!this._restOriginValid || !this._currentLayout)
            return null;
        const items = [];
        const scales = [];
        for (let i = 0; i < this._store.slots.length; i++) {
            const slot = this._store.slots[i];
            const item = this._currentLayout.items[i];
            if (slot.kind !== SlotKind.SEPARATOR && slot.meta?.actor && item) {
                items.push(slot.meta.actor);
                scales.push(item.scale);
            }
        }
        return {
            items,
            scales,
            total: this._currentLayout.restTotal,
            axisStart: this._liveRestOrigin(this._currentLayout),
            pitch: this._currentLayout.pitch,
        };
    }

    vfunc_get_preferred_height(forWidth) {
        if (!this.get_stage())
            return [0, 0];
        const [minHeight, natHeight] = super.vfunc_get_preferred_height.call(this, forWidth);
        if (!this._isHorizontal && this._maxHeight !== -1 && natHeight > this._maxHeight)
            return [minHeight, this._maxHeight];
        return [minHeight, natHeight];
    }

    vfunc_get_preferred_width(forHeight) {
        if (!this.get_stage())
            return [0, 0];
        const [minWidth, natWidth] = super.vfunc_get_preferred_width.call(this, forHeight);
        if (this._isHorizontal && this._maxWidth !== -1 && natWidth > this._maxWidth)
            return [minWidth, this._maxWidth];
        return [minWidth, natWidth];
    }

    get _container() {
        return this._dashContainer;
    }

    _onDestroy() {
        [...this._magnifyReleases.values()].forEach(cancel => cancel());
        this._magnifyVisible = false;
        this._disconnectMagnifyCursor();
        this._removeDragMonitor();
        this._iconDrop.cancel();
        this._stripTimeline?.stop();
        this._stripTimeline?.disconnectObject(this);
        this._stripTimeline = null;
        this._currentLayout = null;
        this._restOriginValid = false;
        this.iconAnimator.destroy();

        if (this._showLabelTimeoutId) {
            GLib.source_remove(this._showLabelTimeoutId);
            this._showLabelTimeoutId = 0;
        }
        if (this._resetHoverTimeoutId) {
            GLib.source_remove(this._resetHoverTimeoutId);
            this._resetHoverTimeoutId = 0;
        }
        if (this._requiresVisibilityTimeout) {
            GLib.source_remove(this._requiresVisibilityTimeout);
            this._requiresVisibilityTimeout = 0;
        }
        if (this._ensureActorVisibilityTimeoutId) {
            GLib.source_remove(this._ensureActorVisibilityTimeoutId);
            this._ensureActorVisibilityTimeoutId = 0;
        }
        if (this._ensureVisibilityDestroyId) {
            this._ensureVisibilityActor?.disconnect(this._ensureVisibilityDestroyId);
            this._ensureVisibilityDestroyId = 0;
            this._ensureVisibilityActor = null;
        }
    }

    _queueRedisplay() {
        Main.queueDeferredWork(this._workId);
    }

    // --- Hover Labels (self-contained, no Dash.Dash.prototype delegation) ---

    _hookUpLabel(item, syncHandler) {
        item.child.connect('notify::hover', () => this._syncLabel(item, syncHandler));
        item.child.connect('clicked', () => {
            this._labelShowing = false;
            item.hideLabel();
        });
        Main.overview.connectObject('hiding', () => {
            this._labelShowing = false;
            item.hideLabel();
        }, item);
        syncHandler?.connect('sync-tooltip', () => this._syncLabel(item, syncHandler));
    }

    _syncLabel(item, syncHandler) {
        if (item._itemDestroyed)
            return;

        const shouldShow = item.child?.hover &&
            (!syncHandler || syncHandler.shouldShowTooltip?.() !== false);

        if (shouldShow) {
            if (this._showLabelTimeoutId === 0) {
                const timeout = this._labelShowing ? 0 : DASH_ITEM_HOVER_TIMEOUT;
                this._showLabelTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeout, () => {
                    this._labelShowing = true;
                    this._showLabelTimeoutId = 0;
                    if (!item._itemDestroyed)
                        item.showLabel();
                    return GLib.SOURCE_REMOVE;
                });
                GLib.Source.set_name_by_id(this._showLabelTimeoutId, '[xdock] item.showLabel');
                if (this._resetHoverTimeoutId > 0) {
                    GLib.source_remove(this._resetHoverTimeoutId);
                    this._resetHoverTimeoutId = 0;
                }
            }
        } else {
            if (this._showLabelTimeoutId > 0) {
                GLib.source_remove(this._showLabelTimeoutId);
                this._showLabelTimeoutId = 0;
            }
            item.hideLabel();
            if (this._labelShowing && this._resetHoverTimeoutId === 0) {
                this._resetHoverTimeoutId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, DASH_ITEM_HOVER_TIMEOUT, () => {
                        this._labelShowing = false;
                        this._resetHoverTimeoutId = 0;
                        return GLib.SOURCE_REMOVE;
                    });
                GLib.Source.set_name_by_id(this._resetHoverTimeoutId, '[xdock] resetHover');
            }
        }
    }

    // --- Drag & Drop (virtual dropGap spring, zero DragPlaceholderItem) ---

    _installDragMonitor() {
        if (this._dragMonitor)
            return;
        this._dragMonitor = {
            dragMotion: this._onItemDragMotion.bind(this),
        };
        DND.addDragMonitor(this._dragMonitor);
    }

    _removeDragMonitor() {
        if (!this._dragMonitor)
            return;
        DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;
    }

    _onItemDragBegin(_overview, source) {
        const app = getAppFromSource(source);
        const appId = app?.get_id() ?? '';
        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const sourceFavIndex = app ? favorites.indexOf(app) : -1;
        const isExternal = source instanceof AppLauncher.LauncherAppIcon ||
            !this.getAppIcons().includes(source);

        this._dragCancelled = false;
        this._dragSourceFavIndex = sourceFavIndex;
        this._iconDrop.cancel();
        this._store.beginDrag({appId, sourceFavIndex, isExternal});
        this._resetMagnifyActors();
        this._installDragMonitor();
    }

    _onItemDragMotion(dragEvent) {
        const app = getAppFromSource(dragEvent.source);
        if (app == null)
            return DND.DragMotionResult.CONTINUE;

        const target = dragEvent.targetActor;
        const overBox = Boolean(target && (target === this._box || this._box.contains(target)));
        const showAppsHovered = Boolean(target && this._showAppsIcon.contains(target));

        if ((!overBox || showAppsHovered) && this._store.dropGapIndex >= 0) {
            this._store.clearDragHover(animationsEnabled());
            this._applyStripLayout();
            this._ensureStripTimeline();
        }

        this._showAppsIcon.setDragApp(showAppsHovered ? app : null);
        return DND.DragMotionResult.CONTINUE;
    }

    _endItemDrag(cancelled) {
        this._removeDragMonitor();
        this._showAppsIcon.setDragApp(null);
        this._dragSourceFavIndex = -1;
        this._store.endDrag({cancelled, animate: animationsEnabled()});
        this._applyStripLayout();
        if (this._store.needsFrame())
            this._ensureStripTimeline();
        else if (this._store.holds.size === 0 && this._magnifyCursorTracker)
            this._sampleMagnifyPointerNow();
    }

    _onItemDragCancelled() {
        this._dragCancelled = true;
        this._endItemDrag(true);
    }

    _onItemDragEnd() {
        if (this._dragCancelled)
            return;
        this._endItemDrag(false);
    }

    _onWindowDragBegin() {
        this.ease({
            opacity: 128,
            duration: OVERVIEW_ANIMATION_TIME / 2,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _onWindowDragEnd() {
        this.ease({
            opacity: 255,
            duration: OVERVIEW_ANIMATION_TIME / 2,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        });
    }

    _slotRestSize() {
        const first = this._store.slots.find(s => s.kind !== SlotKind.SEPARATOR && !s.removing);
        return first ? first.restSize + (first.marginStart ?? 0) + (first.marginEnd ?? 0) : this.iconSize;
    }

    _stripSpacing() {
        if (!this._box.get_stage())
            return 0;
        return this._box.get_theme_node().get_length('spacing');
    }

    _isStripRtl() {
        return this._isHorizontal &&
            Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
    }

    handleDragOver(source, _actor, x, y, _time, {animate = animationsEnabled()} = {}) {
        const app = getAppFromSource(source);
        if (app == null || app.is_window_backed())
            return DND.DragMotionResult.NO_DROP;
        if (!global.settings.is_writable('favorite-apps'))
            return DND.DragMotionResult.NO_DROP;

        const appId = app.get_id();
        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const sourceFavIndex = favorites.indexOf(app);

        if (this._store.drag.kind !== 'dragging') {
            this._dragCancelled = false;
            this._store.beginDrag({
                appId,
                sourceFavIndex,
                isExternal: source instanceof AppLauncher.LauncherAppIcon,
            });
            this._resetMagnifyActors();
            this._installDragMonitor();
        }

        // DND transforms the pointer into this._box's local coordinates because
        // this._box._delegate === this.
        const localAxis = this._isHorizontal ? x : y;

        const pos = this._store.updateDragHover({
            pointerAxis: localAxis,
            spacing: this._stripSpacing(),
            rtl: this._isStripRtl(),
            gapWidth: this._slotRestSize(),
            animate,
        });

        this._applyStripLayout();
        if (this._store.needsFrame())
            this._ensureStripTimeline();

        if (pos < 0)
            return DND.DragMotionResult.CONTINUE;

        // Keep adjacent icons visible when scrolling in fixed-icon-size mode.
        if (Docking.DockManager.settings.iconSizeFixed) {
            const {slots} = this._store;
            if (pos > 0 && slots[pos - 1]?.meta?.actor)
                ensureActorVisibleInScrollView(this._scrollView, slots[pos - 1].meta.actor);
            if (pos < slots.length && slots[pos]?.meta?.actor)
                ensureActorVisibleInScrollView(this._scrollView, slots[pos].meta.actor);
        }

        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source, actor, x, y, time) {
        const app = getAppFromSource(source);
        if (app == null || app.is_window_backed())
            return false;
        if (!global.settings.is_writable('favorite-apps'))
            return false;

        const fromLauncher = source instanceof AppLauncher.LauncherAppIcon;
        if (fromLauncher)
            this.handleDragOver(source, actor, x, y, time, {animate: false});

        const id = app.get_id();
        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const sourceFavIndex = favorites.indexOf(app);
        const srcIsFavorite = sourceFavIndex >= 0;

        const {accepted, insertIndex} = this._store.commitDrop(id);
        if (!accepted) {
            if (fromLauncher)
                source._launcher?.close({animate: false});
            return true;
        }

        const favPos = srcIsFavorite && sourceFavIndex < insertIndex
            ? insertIndex - 1 : insertIndex;

        const laters = global.compositor.get_laters();
        laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            const appFavorites = AppFavorites.getAppFavorites();
            if (srcIsFavorite)
                appFavorites.moveFavoriteToPos(id, favPos);
            else
                appFavorites.addFavoriteAtPos(id, favPos);
            return GLib.SOURCE_REMOVE;
        });

        let startedDropAnim = false;
        if (actor !== source) {
            const findDropSource = () => this.getAppIcons()
                .find(icon => icon.app.get_id() === id)?.getDragActorSource();
            // Wait until reconcileSlots() consumes the virtual drop gap so a
            // reordered icon does not glide toward its pre-drop slot before
            // the deferred favorites redisplay moves it.
            const getDestination = () => this._store.dropGapIndex >= 0
                ? null : findDropSource();
            if (this._iconDrop.start(actor, getDestination, {
                onStopped: () => {
                    this._dropAppId = null;
                    this._store.finishLanding();
                    this.releaseMagnify(this._iconDrop);
                },
            })) {
                startedDropAnim = true;
                this._dropAppId = id;
                this.holdMagnify(this._iconDrop);
                const destination = findDropSource();
                if (destination)
                    this._iconDrop.blendDockIcon(destination);
            }
        }
        if (!startedDropAnim) {
            this._dropAppId = id;
            // Without animations the favorites redisplay runs a frame after
            // the move above.
            // Closing the gap before it adds the icon would shrink the strip
            // for a frame, so wait until reconcileSlots() takes the gap over.
            let framesLeft = 10;
            const finish = () => {
                if (this._store.dropGapIndex >= 0 && framesLeft-- > 0) {
                    laters.add(Meta.LaterType.BEFORE_REDRAW, finish);
                    return GLib.SOURCE_REMOVE;
                }
                this._dropAppId = null;
                this._store.finishLanding();
                if (this._store.holds.size === 0 && this._magnifyCursorTracker)
                    this._sampleMagnifyPointerNow();
                return GLib.SOURCE_REMOVE;
            };
            laters.add(Meta.LaterType.BEFORE_REDRAW, finish);
        }

        if (fromLauncher)
            source._launcher?.close({animate: false});
        return true;
    }

    // --- Magnification & Unified Frame Clock ---

    setMagnifyVisible(visible) {
        this._magnifyVisible = visible;
        this._syncMagnify();
    }

    invalidateMagnifyGeometry() {
        this._restOriginValid = false;
        if (!this._magnifyCursorTracker || this._store.holds.size > 0)
            return;
        if (this._store.influence.value > 0) {
            this._captureRestAnchor();
            this._magnifyStageX = NaN;
            this._magnifyStageY = NaN;
            this._magnifyOnPointer();
        }
    }

    _isMagnifyEnabled() {
        const {settings} = Docking.DockManager;
        return this._magnifyVisible && this.mapped &&
            settings.magnifyIcons && !settings.iconSizeFixed;
    }

    _syncMagnify() {
        const enabled = this._isMagnifyEnabled();
        if (enabled && !this._magnifyCursorTracker) {
            const tracker = global.backend.get_cursor_tracker();
            this._magnifyCursorId = tracker.connect('position-invalidated', () =>
                this._magnifyOnPointer());
            this._magnifyCursorTracker = tracker;
        } else if (!enabled && this._magnifyCursorTracker) {
            this._disconnectMagnifyCursor();
            this._resetMagnify();
        }
    }

    _disconnectMagnifyCursor() {
        if (!this._magnifyCursorTracker)
            return;
        this._magnifyCursorTracker.disconnect(this._magnifyCursorId);
        this._magnifyCursorTracker = null;
        this._magnifyCursorId = 0;
    }

    _resetMagnifyActors() {
        this._restOriginValid = false;
        this._magnifyStageX = NaN;
        this._magnifyStageY = NaN;
        for (const slot of this._store.slots) {
            const actor = slot.meta?.actor;
            if (!actor)
                continue;
            actor.setMagnifyTranslation?.(0);
            if (actor._magnifyScale !== undefined && actor._magnifyScale !== 1) {
                actor.setMagnifyScale(1);
                actor.child?.updateIconGeometry?.();
            }
        }
        this._applyStripLayout();
    }

    _resetMagnify() {
        this._stripStartedAt = 0;
        this._stripTimeline?.stop();
        this._store.resetMagnify();
        this._resetMagnifyActors();
    }

    /**
     * Hold the row exactly as it is painted while a menu, launcher, or drop
     * flight is active.
     *
     * @param {*} reason identifies the hold
     */
    holdMagnify(reason) {
        this._magnifyReleases.get(reason)?.();
        this._store.holdMagnify(reason);
        if (!this._store.needsFrame()) {
            this._stripStartedAt = 0;
            this._stripTimeline?.stop();
        }
    }

    /**
     * Release a hold once `popups` have finished hiding so a fading popup
     * anchored to the dock does not drift as the row eases back.
     *
     * @param {*} reason the hold to release
     * @param {Clutter.Actor[]} popups actors that may still be closing
     */
    releaseMagnify(reason, popups = []) {
        this._magnifyReleases.get(reason)?.();
        const closing = popups.filter(actor => actor?.visible);
        if (!closing.length) {
            this._releaseMagnify(reason);
            return;
        }
        const token = {};
        const settle = () => {
            if (closing.some(actor => actor.visible))
                return;
            cancel();
            this._releaseMagnify(reason);
        };
        const cancel = () => {
            closing.forEach(actor => actor.disconnectObject(token));
            this._magnifyReleases.delete(reason);
        };
        closing.forEach(actor => actor.connectObject(
            'notify::visible', settle,
            'destroy', () => {
                cancel();
                this._releaseMagnify(reason);
            }, token));
        this._magnifyReleases.set(reason, cancel);
    }

    _releaseMagnify(reason) {
        if (!this._store.releaseMagnify(reason))
            return;
        if (!this._magnifyCursorTracker)
            return;
        this._sampleMagnifyPointerNow();
    }

    _sampleMagnifyPointerNow() {
        this._magnifyStageX = NaN;
        this._magnifyStageY = NaN;
        this._magnifyOnPointer();
    }

    get _magnifyLimit() {
        const limit = this._isHorizontal ? this._maxWidth : this._maxHeight;
        return limit > 0 ? limit : Infinity;
    }

    _getStripAnchor() {
        const {settings} = Docking.DockManager;
        const anchoredAtStart = settings.dockExtended && !settings.alwaysCenterIcons;
        return anchoredAtStart ? Number(this._isStripRtl()) : 0.5;
    }

    _measureOutsideSize(restTotal) {
        if (!this._dashContainer.get_stage())
            return 0;
        const layout = this._dashContainer.get_layout_manager();
        const node = this._dashContainer.get_theme_node();
        let [minimum, natural] = this._isHorizontal
            ? layout.get_preferred_width(this._dashContainer, -1)
            : layout.get_preferred_height(this._dashContainer, -1);
        [minimum, natural] = this._isHorizontal
            ? node.adjust_preferred_width(minimum, natural)
            : node.adjust_preferred_height(minimum, natural);
        const liveTotal = this._currentLayout?.liveTotal ?? restTotal;
        return Math.max(0, natural - liveTotal);
    }

    _captureRestAnchor() {
        if (!this._box.get_stage() || !this._store.slots.length)
            return false;

        if (this._store.influence.value === 0) {
            this._refreshSlotRestSizes();
            this._applyStripLayout();
        }

        // Allocation getter finishes any pending layout so stage origin is
        // read from the same completed layout pass.
        this._box.get_allocation_box();
        const [boxW, boxH] = this._box.get_transformed_size();
        const [stageX, stageY] = this._box.get_transformed_position();
        const layout = this._ensureStripLayout();
        if (!(layout.pitch > 0))
            return false;

        const anchor = this._getStripAnchor();
        const currentStart = this._isHorizontal ? stageX : stageY;
        const candidateOrigin = currentStart + layout.growth * anchor;
        const keepSubpixelOrigin = this._store.influence.value > 0 &&
            Number.isFinite(this._anchorOrigin) &&
            Math.abs(candidateOrigin - this._liveRestOrigin(layout)) <= 1;
        if (!keepSubpixelOrigin) {
            this._anchorOrigin = candidateOrigin;
            this._anchorRestTotal = layout.restTotal;
        }
        this._anchorAcrossStart = this._isHorizontal ? stageY : stageX;
        this._anchorAcrossSize = this._isHorizontal ? boxH : boxW;
        this._anchorOutside = this._measureOutsideSize(layout.restTotal);
        this._anchorPitch = layout.pitch;
        this._restOriginValid = true;
        return true;
    }

    _liveRestOrigin(layout) {
        if (!this._restOriginValid) {
            const [stageX, stageY] = this._box.get_transformed_position();
            return (this._isHorizontal ? stageX : stageY) + layout.growth * this._getStripAnchor();
        }
        return this._anchorOrigin -
            (layout.restTotal - this._anchorRestTotal) * this._getStripAnchor();
    }

    _isMagnifyHit(x, y, layout) {
        const {settings} = Docking.DockManager;
        const restStart = this._liveRestOrigin(layout);
        const pitch = layout.pitch || this._anchorPitch;
        const acrossOverflow = pitch * Math.max(0, settings.magnifyMaxScale - 1);
        const axis = this._isHorizontal ? x : y;
        const across = this._isHorizontal ? y : x;
        return axis >= restStart - pitch / 2 &&
            axis <= restStart + layout.restTotal + pitch / 2 &&
            across >= this._anchorAcrossStart - acrossOverflow &&
            across <= this._anchorAcrossStart + this._anchorAcrossSize + acrossOverflow;
    }

    _magnifyOnPointer() {
        if (!this._isMagnifyEnabled() || this._store.holds.size > 0)
            return;

        const [x, y] = global.get_pointer();
        if (x === this._magnifyStageX && y === this._magnifyStageY)
            return;

        if (!this._restOriginValid && !this._captureRestAnchor())
            return;

        const layout = this._ensureStripLayout();
        const maxStripTotal = this._magnifyLimit - this._anchorOutside;
        const inside = maxStripTotal > layout.restTotal && this._isMagnifyHit(x, y, layout);

        if (!inside && this._store.influence.value === 0 && !this._stripTimeline?.is_playing())
            return;

        this._magnifyStageX = x;
        this._magnifyStageY = y;

        const axis = this._isHorizontal ? x : y;
        const restStart = this._liveRestOrigin(layout);
        this._store.setPointer(inside, axis - restStart);
        this._magnifyTimelineActivated = true;
        this._ensureStripTimeline();
    }

    _ensureStripTimeline() {
        if (this._stripTimeline?.is_playing())
            return;
        if (!this._stripTimeline) {
            this._stripTimeline = new Clutter.Timeline({
                actor: this, duration: 1000, repeat_count: -1,
            });
            this._stripTimeline.connectObject('new-frame', timeline => {
                const now = GLib.get_monotonic_time();
                const slowDown = St.Settings.get().slow_down_factor || 1;
                const elapsed = this._stripStartedAt
                    ? (now - this._stripStartedAt) / 1000 / slowDown
                    : timeline.get_delta();
                this._stripStartedAt = now;
                const dtMs = Math.min(Math.max(1, elapsed), 100);
                if (!this._stepStrip(dtMs)) {
                    this._stripStartedAt = 0;
                    timeline.stop();
                }
            }, this);
        }
        this._stripStartedAt = GLib.get_monotonic_time();
        this._stripTimeline.start();
    }

    _stepStrip(dtMs) {
        const {settings} = Docking.DockManager;
        const animOn = animationsEnabled();
        const magnifyDurationMs = animOn ? settings.magnifyDuration : 0;
        const slotDurationMs = animOn ? DASH_ANIMATION_TIME : 0;

        // Refresh pointer target relative to current restOrigin in case slot
        // presence smoothly changed restTotal while stationary.
        if (this._store.holds.size === 0 && this._isMagnifyEnabled() && this._restOriginValid &&
            Number.isFinite(this._magnifyStageX) && Number.isFinite(this._magnifyStageY)) {
            const layout = this._ensureStripLayout();
            const inside = this._isMagnifyHit(this._magnifyStageX, this._magnifyStageY, layout);
            const axis = this._isHorizontal ? this._magnifyStageX : this._magnifyStageY;
            this._store.setPointer(inside, axis - this._liveRestOrigin(layout));
        }

        const wasSettlingDrag = this._store.drag.kind === 'settling';
        const {active, pruned} = this._store.step({
            dtMs,
            magnifyDurationMs,
            slotDurationMs,
        });

        for (const slot of pruned)
            slot.meta?.actor?.destroy();

        this._applyStripLayout();

        // When a cancelled drag finishes closing its virtual gap, sample the
        // pointer only after the zero-gap layout has been applied so the fresh
        // anchor reads the true resting width and stage origin.
        if (wasSettlingDrag && this._store.drag.kind === 'idle' &&
            this._store.holds.size === 0 && this._isMagnifyEnabled()) {
            this._restOriginValid = false;
            this._sampleMagnifyPointerNow();
        }

        const stillActive = active || this._store.needsFrame();

        // When magnification finishes returning to 0, clear translations and
        // update window minimize icon geometries cleanly.
        if (!stillActive && this._store.influence.value === 0) {
            for (const slot of this._store.slots) {
                const actor = slot.meta?.actor;
                if (!actor)
                    continue;
                actor.setMagnifyTranslation?.(0);
                actor.setMagnifyScale?.(1);
                actor.child?.updateIconGeometry?.();
            }
            this._restOriginValid = false;
        }

        return stillActive;
    }

    _computeCurrentLayout() {
        const {settings} = Docking.DockManager;
        const maxStripTotal = this._restOriginValid
            ? this._magnifyLimit - this._anchorOutside
            : this._magnifyLimit;
        return this._store.computeLayout({
            spacing: this._stripSpacing(),
            rtl: this._isStripRtl(),
            anchor: this._getStripAnchor(),
            maxTotal: maxStripTotal,
            magnifyEnabled: this._isMagnifyEnabled(),
            maxScale: settings.magnifyMaxScale,
            rangeFactor: settings.magnifyRangeFactor,
        });
    }

    _ensureStripLayout() {
        this._currentLayout ??= this._computeCurrentLayout();
        return this._currentLayout;
    }

    _getPreferredStripAxisLength() {
        const layout = this._ensureStripLayout();
        return layout.liveTotal;
    }

    _applyStripLayout() {
        const layout = this._computeCurrentLayout();
        this._currentLayout = layout;

        for (let i = 0; i < this._store.slots.length; i++) {
            const slot = this._store.slots[i];
            const item = layout.items[i];
            const actor = slot.meta?.actor;
            if (!actor || !item)
                continue;
            actor.setStripPresence?.(item.presence);
            actor.setMagnifyScale?.(item.scale);
        }

        const roundedTotal = Math.ceil(layout.liveTotal);
        if (roundedTotal !== this._lastStepLayoutWidth || layout.growth > 0 ||
            this._store.dropGapWidth.value > 0 ||
            this._store.slots.some(s => s.presence.value < 1)) {
            this._lastStepLayoutWidth = roundedTotal;
            this._box.queue_relayout();
        }
        return layout;
    }

    _syncStripSubpixels(layout, _box, _baseOffset) {
        if (!layout || (this._store.influence.value === 0 && !this._stripTimeline?.is_playing())) {
            for (const slot of this._store.slots)
                slot.meta?.actor?.setMagnifyTranslation?.(0);
            return;
        }

        const restStart = this._liveRestOrigin(layout);
        for (let i = 0; i < this._store.slots.length; i++) {
            const slot = this._store.slots[i];
            const item = layout.items[i];
            const actor = slot.meta?.actor;
            if (!actor || !actor.visible || !actor.setMagnifyTranslation || !item)
                continue;
            const target = restStart + item.restCenter + item.offset;
            const current = actor.getMagnifyAxisCenter();
            const previous = this._isHorizontal ? actor.translation_x : actor.translation_y;
            actor.setMagnifyTranslation(previous + target - current);
        }
    }

    // --- Scroll, Visibility & Icon Construction ---

    _onScrollEvent(actor, event) {
        if (!Docking.DockManager.settings.iconSizeFixed)
            return Clutter.EVENT_PROPAGATE;

        this._ensureItemVisibility(null);

        if (event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_STOP;

        let adjustment;
        let delta = 0;

        if (this._isHorizontal) {
            adjustment = this._scrollView.get_hadjustment
                ? this._scrollView.get_hadjustment()
                : this._scrollView.get_hscroll_bar().get_adjustment();
        } else {
            adjustment = this._scrollView.get_vadjustment
                ? this._scrollView.get_vadjustment()
                : this._scrollView.get_vscroll_bar().get_adjustment();
        }

        const increment = adjustment.step_increment;
        const [dx, dy] = event.get_scroll_delta();

        if (this._isHorizontal)
            delta = (Math.abs(dx) > Math.abs(dy) ? dx : dy) * increment;
        else
            delta = dy * increment;

        const value = adjustment.get_value();
        if (Number.isNaN(value))
            adjustment.set_value(delta);
        else
            adjustment.set_value(value + delta);

        return Clutter.EVENT_STOP;
    }

    _ensureItemVisibility(actor) {
        if (this._ensureActorVisibilityTimeoutId) {
            GLib.source_remove(this._ensureActorVisibilityTimeoutId);
            this._ensureActorVisibilityTimeoutId = 0;
        }
        if (this._ensureVisibilityDestroyId) {
            this._ensureVisibilityActor.disconnect(this._ensureVisibilityDestroyId);
            this._ensureVisibilityDestroyId = 0;
            this._ensureVisibilityActor = null;
        }

        if (actor?.hover) {
            const adj = this._isHorizontal
                ? this._scrollView.hadjustment : this._scrollView.vadjustment;
            if (adj && adj.upper <= adj.page_size)
                return;
            this._ensureVisibilityActor = actor;
            this._ensureVisibilityDestroyId =
                actor.connect('destroy', () => this._ensureItemVisibility(null));
            this._ensureActorVisibilityTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, 100, () => {
                    this._ensureActorVisibilityTimeoutId = 0;
                    ensureActorVisibleInScrollView(this._scrollView, actor);
                    this._ensureItemVisibility(null);
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _createAppItem(app) {
        const appIcon = new AppIcons.makeAppIcon(app, this._monitorIndex, this.iconAnimator);

        if (appIcon._draggable) {
            appIcon._draggable.connect('drag-begin', () => {
                appIcon.opacity = 50;
            });
            appIcon._draggable.connect('drag-end', () => {
                appIcon.opacity = 255;
            });
        }

        const item = new DockDashItemContainer(this._position);
        appIcon.connectObject('menu-state-changed', (_, opened) => {
            this._itemMenuStateChanged(item, opened);
        }, this);

        item.setChild(appIcon);

        appIcon.connectObject('notify::hover', a => this._ensureItemVisibility(a), this);
        appIcon.connectObject('clicked', actor => {
            ensureActorVisibleInScrollView(this._scrollView, actor);
        }, this);

        appIcon.connectObject('key-focus-in', actor => {
            const [xShift, yShift] = ensureActorVisibleInScrollView(this._scrollView, actor);
            if (appIcon._menu) {
                appIcon._menu._boxPointer.xOffset = -xShift;
                appIcon._menu._boxPointer.yOffset = -yShift;
            }
        }, this);

        appIcon.connectObject('notify::focused', () => {
            const {settings} = Docking.DockManager;
            if (appIcon.focused && settings.scrollToFocusedApplication)
                ensureActorVisibleInScrollView(this._scrollView, item);
        }, this);

        appIcon.connectObject('notify::urgent', () => {
            if (appIcon.urgent) {
                ensureActorVisibleInScrollView(this._scrollView, item);
                if (Docking.DockManager.settings.showDockUrgentNotify)
                    this._requireVisibility();
            }
        }, this);

        appIcon.label_actor = null;
        item.setLabelText(app.get_name());

        appIcon.icon.setIconSize(this.iconSize);
        this._hookUpLabel(item, appIcon);

        const updateGeometryIfSettled = () => {
            if (this.isMagnifying)
                return;
            appIcon.updateIconGeometry();
        };
        item.connectObject('notify::allocation', updateGeometryIfSettled,
            'notify::translation-x', updateGeometryIfSettled,
            'notify::translation-y', updateGeometryIfSettled, appIcon);

        const refreshMetrics = () => this._onSlotStyleChanged(item);
        item.connectObject('style-changed', refreshMetrics, this);
        appIcon.connectObject('style-changed', refreshMetrics, this);

        return item;
    }

    _onSlotStyleChanged(actor) {
        if (!actor || actor._itemDestroyed || !actor.get_stage())
            return;
        const slot = this._store.slots.find(s => s.meta?.actor === actor);
        if (!slot)
            return;
        const m = this._measureActorRestSize(actor, false);
        if (m.restSize === slot.restSize &&
            m.marginStart === slot.marginStart &&
            m.marginEnd === slot.marginEnd)
            return;
        slot.restSize = m.restSize;
        slot.marginStart = m.marginStart;
        slot.marginEnd = m.marginEnd;
        if (this._store.influence.value === 0 && !this._stripTimeline?.is_playing())
            this._restOriginValid = false;
        this._applyStripLayout();
    }

    _measureActorRestSize(actor, ensureStyle = true) {
        if (!actor || !actor.get_stage())
            return {restSize: this.iconSize, marginStart: 0, marginEnd: 0};
        if (actor.getRestAxisMetrics) {
            const metrics = actor.getRestAxisMetrics(this._isHorizontal, ensureStyle);
            return {
                restSize: metrics.restSize > 0 ? metrics.restSize : this.iconSize,
                marginStart: metrics.marginStart,
                marginEnd: metrics.marginEnd,
            };
        }
        if (ensureStyle)
            actor.ensure_style?.();
        const marginStart = this._isHorizontal ? actor.margin_left : actor.margin_top;
        const marginEnd = this._isHorizontal ? actor.margin_right : actor.margin_bottom;
        const [, nat] = this._isHorizontal
            ? actor.get_preferred_width(-1)
            : actor.get_preferred_height(-1);
        const content = nat - marginStart - marginEnd;
        return {
            restSize: content > 0 ? content : this.iconSize,
            marginStart: marginStart > 0 ? marginStart : 0,
            marginEnd: marginEnd > 0 ? marginEnd : 0,
        };
    }

    _requireVisibility() {
        this.requiresVisibility = true;

        if (this._requiresVisibilityTimeout)
            GLib.source_remove(this._requiresVisibilityTimeout);

        this._requiresVisibilityTimeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            DASH_VISIBILITY_TIMEOUT, () => {
                this._requiresVisibilityTimeout = 0;
                this.requiresVisibility = false;
                return GLib.SOURCE_REMOVE;
            });
    }

    getAppIcons() {
        const appIcons = [];
        for (const slot of this._store.slots) {
            if (slot.removing || slot.kind === SlotKind.SEPARATOR)
                continue;
            const actor = slot.meta?.actor;
            if (actor?.child?.icon)
                appIcons.push(actor.child);
        }
        return appIcons;
    }

    _itemMenuStateChanged(item, opened) {
        if (opened) {
            item.hideLabel?.();
            this.holdMagnify(item);
            this.emit('menu-opened');
        } else {
            const icon = item.child;
            this.releaseMagnify(item,
                [item._menu?.actor, icon?._menu?.actor, icon?._previewMenu?.actor]);
            this.emit('menu-closed');
        }
    }

    _adjustIconSize() {
        const iconChildren = [];
        for (const slot of this._store.slots) {
            if (slot.removing || slot.kind === SlotKind.SEPARATOR)
                continue;
            const actor = slot.meta?.actor;
            if (actor?.child?._delegate?.icon)
                iconChildren.push(actor);
        }
        iconChildren.push(this._showAppsIcon);

        if (this._maxWidth === -1 && this._maxHeight === -1)
            return;
        if (!this._container.get_stage())
            return;

        const themeNode = this._dashContainer.get_theme_node();
        const maxAllocation = new Clutter.ActorBox({
            x1: 0,
            y1: 0,
            x2: this._isHorizontal ? this._maxWidth : 42,
            y2: this._isHorizontal ? 42 : this._maxHeight,
        });
        const maxContent = themeNode.get_content_box(maxAllocation);
        let availSpace = this._isHorizontal
            ? maxContent.get_width() : maxContent.get_height();

        const spacing = themeNode.get_length('spacing');
        const [{child: firstButton}] = iconChildren;
        const {child: firstIcon} = firstButton?.icon ?? {child: null};
        if (!firstIcon)
            return;

        firstIcon.ensure_style();
        const [, , iconWidth, iconHeight] = firstIcon.get_preferred_size();
        const [, , buttonWidth, buttonHeight] = firstButton.get_preferred_size();
        const {settings} = Docking.DockManager;
        const extraSlots = settings.magnifyIcons && !settings.iconSizeFixed
            ? (settings.magnifyMaxScale - 1) *
                Math.min(iconChildren.length - 1, Math.ceil(settings.magnifyRangeFactor))
            : 0;
        const effectiveCount = iconChildren.length + extraSlots;

        if (this._isHorizontal) {
            availSpace -= effectiveCount * (buttonWidth - iconWidth) +
                           (iconChildren.length - 1) * spacing;
            if (this._separator) {
                const [, , separatorWidth] = this._separator.get_preferred_size();
                availSpace -= separatorWidth + spacing;
            }
        } else {
            availSpace -= effectiveCount * (buttonHeight - iconHeight) +
                           (iconChildren.length - 1) * spacing;
            if (this._separator) {
                const [, , , separatorHeight] = this._separator.get_preferred_size();
                availSpace -= separatorHeight + spacing;
            }
        }

        const maxIconSize = availSpace / effectiveCount;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const iconSizes = this._availableIconSizes.map(s => s * scaleFactor);

        let [newIconSize] = this._availableIconSizes;
        for (let i = 0; i < iconSizes.length; i++) {
            if (iconSizes[i] <= maxIconSize)
                newIconSize = this._availableIconSizes[i];
        }

        if (newIconSize === this.iconSize)
            return;

        const oldIconSize = this.iconSize;
        this.iconSize = newIconSize;
        this.emit('icon-size-changed');

        const scale = oldIconSize / newIconSize;
        for (let i = 0; i < iconChildren.length; i++) {
            const {icon} = iconChildren[i].child._delegate;
            icon.setIconSize(this.iconSize);

            if (!Main.overview.visible || Main.overview.animationInProgress ||
                !this._shownInitially)
                continue;

            const [targetWidth, targetHeight] = icon.icon.get_size();
            icon.icon.set_size(icon.icon.width * scale, icon.icon.height * scale);
            icon.icon.ease({
                width: targetWidth,
                height: targetHeight,
                duration: DASH_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                // Slots are sized from cached measurements; take the final size.
                onStopped: i === iconChildren.length - 1
                    ? () => this._refreshSlotRestSizes() : undefined,
            });
        }

        if (this._separator) {
            const animateProperties = this._isHorizontal
                ? {height: this.iconSize} : {width: this.iconSize};
            this._separator.ease({
                ...animateProperties,
                duration: DASH_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        this._refreshSlotRestSizes();
    }

    _refreshSlotRestSizes() {
        this._store.updateSlotSizes(slot => this._measureActorRestSize(slot.meta?.actor));
    }

    _ensureSeparator() {
        if (!this._separator) {
            this._separator = new St.Widget({
                style_class: 'dash-separator',
                x_align: this._isHorizontal
                    ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.CENTER,
                y_align: this._isHorizontal
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL,
                width: this._isHorizontal ? -1 : this.iconSize,
                height: this._isHorizontal ? this.iconSize : -1,
                reactive: true,
                track_hover: true,
            });
            this._separator.connect('notify::hover', a => this._ensureItemVisibility(a));
        }
        return this._separator;
    }

    _redisplay() {
        const favorites = AppFavorites.getAppFavorites().getFavoriteMap();
        let running = this._appSystem.get_running();
        const dockManager = Docking.DockManager.getDefault();
        const {settings} = dockManager;

        this._scrollView.set({
            xAlign: Clutter.ActorAlign.FILL,
            yAlign: Clutter.ActorAlign.FILL,
        });
        if (settings.dockExtended) {
            if (!this._isHorizontal) {
                this._scrollView.yAlign = settings.alwaysCenterIcons
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
            } else {
                this._scrollView.xAlign = settings.alwaysCenterIcons
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
            }
        }

        if (settings.isolateWorkspaces || settings.isolateMonitors) {
            const monitorIndex = this._monitorIndex;
            running = running.filter(app =>
                AppIcons.getInterestingWindows(app.get_windows(), monitorIndex).length);
        }

        // Preserve existing running-app order across redisplays. A slot still
        // fading out is included: reconcileSlots() revives it, so its app must
        // keep the same icon or the old one is stranded in the strip.
        const existingById = new Map();
        const oldApps = [];
        for (const slot of this._store.slots) {
            if (slot.kind === SlotKind.SEPARATOR)
                continue;
            const app = slot.meta?.app;
            const actor = slot.meta?.actor;
            if (app && actor && !actor._itemDestroyed) {
                existingById.set(slot.id, {app, actor});
                oldApps.push(app);
            }
        }

        const favApps = [];
        const nonFavApps = [];
        const {showFavorites} = settings;
        if (showFavorites)
            favApps.push(...Object.values(favorites));

        if (settings.showRunning) {
            oldApps.forEach(oldApp => {
                const index = running.indexOf(oldApp);
                if (index > -1) {
                    const [app] = running.splice(index, 1);
                    if (!showFavorites || !(app.get_id() in favorites))
                        nonFavApps.push(app);
                }
            });
            running.forEach(app => {
                if (!showFavorites || !(app.get_id() in favorites))
                    nonFavApps.push(app);
            });
        }

        this._signalsHandler.removeWithLabel(Labels.SHOW_MOUNTS);
        if (dockManager.removables) {
            this._signalsHandler.addWithLabel(Labels.SHOW_MOUNTS,
                dockManager.removables, 'changed', this._queueRedisplay.bind(this));
            dockManager.removables.getApps().forEach(removable => {
                if (!nonFavApps.includes(removable) && !favApps.includes(removable))
                    nonFavApps.push(removable);
            });
        }

        if (dockManager.trash) {
            const trashApp = dockManager.trash.getApp();
            if (!nonFavApps.includes(trashApp) && !favApps.includes(trashApp))
                nonFavApps.push(trashApp);
        }

        // Build unified ordered slot descriptors (favorites, optional
        // separator, running/locations, and registered providers).
        const desired = [];
        const makeAppDescriptor = (app, favorite) => {
            const id = `app:${app.get_id()}`;
            const reused = existingById.get(id);
            const canReuse = Boolean(reused && reused.app === app);
            if (reused && !canReuse)
                reused.actor.destroy();
            const actor = canReuse ? reused.actor : this._createAppItem(app);
            if (!actor.get_parent())
                this._box.add_child(actor);
            const metrics = this._measureActorRestSize(actor);
            return {
                id,
                kind: app.location || app.isTrash ? SlotKind.LOCATION : SlotKind.APP,
                favorite,
                magnifiable: true,
                ...metrics,
                meta: {app, actor},
            };
        };

        for (const extra of this._store.getProviderSlots('before-favorites'))
            desired.push(extra);

        for (const app of favApps)
            desired.push(makeAppDescriptor(app, true));

        const afterFavExtras = this._store.getProviderSlots('after-favorites');
        const endExtras = this._store.getProviderSlots('end');
        const hasRightSection = nonFavApps.length > 0 || afterFavExtras.length > 0 || endExtras.length > 0;

        if (favApps.length > 0 && hasRightSection) {
            const sep = this._ensureSeparator();
            if (!sep.get_parent())
                this._box.add_child(sep);
            const sepMetrics = this._measureActorRestSize(sep);
            desired.push({
                id: 'sep:favorites',
                kind: SlotKind.SEPARATOR,
                favorite: false,
                magnifiable: false,
                ...sepMetrics,
                meta: {actor: sep},
            });
        } else if (this._separator) {
            this._separator.destroy();
            this._separator = null;
        }

        for (const extra of afterFavExtras)
            desired.push(extra);

        for (const app of nonFavApps)
            desired.push(makeAppDescriptor(app, false));

        for (const extra of endExtras)
            desired.push(extra);

        const animate = this._shownInitially &&
            !Main.layoutManager._startingUp &&
            !Main.overview.animationInProgress &&
            animationsEnabled();
        if (!this._shownInitially)
            this._shownInitially = true;

        const {added, pruned} = this._store.reconcileSlots(desired, {animate});

        if (this._dropAppId) {
            const dropSource = this.getAppIcons()
                .find(icon => icon.app.get_id() === this._dropAppId)?.getDragActorSource();
            this._iconDrop.ensureDockIconHidden(dropSource);
        }

        for (const slot of pruned) {
            if (slot.kind !== SlotKind.SEPARATOR)
                slot.meta?.actor?.destroy();
        }

        // Keep Clutter child order aligned with logical slot order for Tab focus
        // navigation and AT-SPI tree order.
        for (let i = 0; i < this._store.slots.length; i++) {
            const actor = this._store.slots[i].meta?.actor;
            if (actor && actor.get_parent() === this._box)
                this._box.set_child_at_index(actor, i);
        }

        this._adjustIconSize();
        this._refreshSlotRestSizes();

        for (const slot of added) {
            const app = slot.meta?.app;
            const actor = slot.meta?.actor;
            if (!app || !actor)
                continue;
            const landing = app.get_id() === this._dropAppId;
            if (landing)
                this._iconDrop.blendDockIcon(actor.child.getDragActorSource());
            actor.show(false);
        }

        this._applyStripLayout();
        if (this._store.needsFrame())
            this._ensureStripTimeline();

        this._updateNumberOverlay();
        this.updateShowAppsButton();
    }

    _updateNumberOverlay() {
        const appIcons = this.getAppIcons();
        let counter = 1;
        appIcons.forEach(icon => {
            if (counter < 10) {
                icon.setNumberOverlay(counter);
                counter++;
            } else if (counter === 10) {
                icon.setNumberOverlay(0);
                counter++;
            } else {
                icon.setNumberOverlay(-1);
            }
            icon.updateNumberOverlay();
        });
    }

    toggleNumberOverlay(activate) {
        const appIcons = this.getAppIcons();
        appIcons.forEach(icon => icon.toggleNumberOverlay(activate));
    }

    _initializeIconSize(maxSize) {
        const maxAllowed = baseIconSizes[baseIconSizes.length - 1];
        maxSize = Math.min(maxSize, maxAllowed);

        if (Docking.DockManager.settings.iconSizeFixed) {
            this._availableIconSizes = [maxSize];
        } else {
            this._availableIconSizes = baseIconSizes.filter(val => val < maxSize);
            this._availableIconSizes.push(maxSize);
        }
    }

    setIconSize(maxSize, doNotAnimate) {
        this._initializeIconSize(maxSize);
        if (doNotAnimate)
            this._shownInitially = false;
        this._queueRedisplay();
    }

    syncThemeStyles() {
        const shrink = Docking.DockManager.settings.customThemeShrink;
        const syncLabel = label => {
            if (!label)
                return;
            if (shrink)
                label.add_style_class_name('shrink');
            else
                label.remove_style_class_name('shrink');
        };
        for (const slot of this._store.slots)
            syncLabel(slot.meta?.actor?.label);
        syncLabel(this._showAppsIcon?.label);
        this._refreshSlotRestSizes();
        this._applyStripLayout();
    }

    refreshAppIcons() {
        for (const icon of this.getAppIcons()) {
            icon.icon?.update?.();
            icon._indicator?.update?.();
        }
        this._showAppsIcon?.icon?.update?.();
    }

    resetAppIcons() {
        const slots = [...this._store.slots];
        this._store.reconcileSlots([], {animate: false});
        for (const slot of slots) {
            if (slot.kind !== SlotKind.SEPARATOR)
                slot.meta?.actor?.destroy();
        }
        if (this._separator) {
            this._separator.destroy();
            this._separator = null;
        }
        this._shownInitially = false;
        this._redisplay();
    }

    get showAppsButton() {
        return this._showAppsIcon.toggleButton;
    }

    showShowAppsButton() {
        if (!this._showAppsIcon.visible) {
            this.invalidateMagnifyGeometry();
            this._queueRedisplay();
        }
        this._showAppsIcon.visible = true;
        this._showAppsIcon.show(true);
        this.updateShowAppsButton();
    }

    hideShowAppsButton() {
        if (this._showAppsIcon.visible) {
            this.invalidateMagnifyGeometry();
            this._queueRedisplay();
        }
        this._showAppsIcon.visible = false;
    }

    get maxWidth() {
        return this._maxWidth;
    }

    get maxHeight() {
        return this._maxHeight;
    }

    set maxWidth(maxWidth) {
        this.setMaxSize(maxWidth, this._maxHeight);
    }

    set maxHeight(maxHeight) {
        this.setMaxSize(this._maxWidth, maxHeight);
    }

    setMaxSize(maxWidth, maxHeight) {
        if (this._maxWidth === maxWidth && this._maxHeight === maxHeight)
            return;
        this._maxWidth = maxWidth;
        this._maxHeight = maxHeight;
        this._queueRedisplay();
    }

    updateShowAppsButton() {
        if (this._showAppsIcon.get_parent() && !this._showAppsIcon.visible)
            return;

        const {settings} = Docking.DockManager;
        const notifiedProperties = [];
        const showAppsContainer = settings.showAppsAlwaysInTheEdge || !settings.dockExtended
            ? this._dashContainer : this._boxContainer;
        const parent = this._showAppsIcon.get_parent();
        const edge = settings.showAppsAtTop
            ? showAppsContainer.get_first_child() : showAppsContainer.get_last_child();
        if (parent && (parent !== showAppsContainer || edge !== this._showAppsIcon)) {
            this.invalidateMagnifyGeometry();
            this._queueRedisplay();
        }
        const needsFirstLastChildWorkaround = Config.PACKAGE_VERSION.split('.')[0] < 49;

        if (needsFirstLastChildWorkaround) {
            this._signalsHandler.addWithLabel(Labels.FIRST_LAST_CHILD_WORKAROUND,
                showAppsContainer, 'notify',
                (_obj, pspec) => notifiedProperties.push(pspec.name));
        }

        if (this._showAppsIcon.get_parent() !== showAppsContainer) {
            this._showAppsIcon.get_parent()?.remove_child(this._showAppsIcon);
            if (settings.showAppsAtTop)
                showAppsContainer.insert_child_below(this._showAppsIcon, null);
            else
                showAppsContainer.insert_child_above(this._showAppsIcon, null);
        } else if (settings.showAppsAtTop) {
            showAppsContainer.set_child_below_sibling(this._showAppsIcon, null);
        } else {
            showAppsContainer.set_child_above_sibling(this._showAppsIcon, null);
        }

        if (needsFirstLastChildWorkaround) {
            this._signalsHandler.removeWithLabel(Labels.FIRST_LAST_CHILD_WORKAROUND);
            if (!notifiedProperties.includes('first-child'))
                showAppsContainer.notify('first-child');
            if (!notifiedProperties.includes('last-child'))
                showAppsContainer.notify('last-child');
        }
    }
});

/**
 * Adjust horizontal and vertical scrolling to keep `actor` visible inside
 * `scrollView`, returning the applied `[dx, dy]` shift.
 *
 * @param scrollView
 * @param actor
 */
function ensureActorVisibleInScrollView(scrollView, actor) {
    const vAdjustment = scrollView.vadjustment ?? scrollView.vscroll.adjustment;
    const hAdjustment = scrollView.hadjustment ?? scrollView.hscroll.adjustment;
    const {value: vValue0, pageSize: vPageSize, upper: vUpper} = vAdjustment;
    const {value: hValue0, pageSize: hPageSize, upper: hUpper} = hAdjustment;
    let [hValue, vValue] = [hValue0, vValue0];
    let vOffset = 0;
    let hOffset = 0;

    const fade = scrollView.get_effect('fade');
    if (fade) {
        vOffset = fade.fade_margins.top;
        hOffset = fade.fade_margins.left;
    }

    const box = actor.get_allocation_box();
    let {y1, y2, x1, x2} = box;

    let parent = actor.get_parent();
    while (parent !== scrollView) {
        if (!parent)
            throw new Error('Actor not in scroll view');

        const parentBox = parent.get_allocation_box();
        y1 += parentBox.y1;
        y2 += parentBox.y1;
        x1 += parentBox.x1;
        x2 += parentBox.x1;
        parent = parent.get_parent();
    }

    if (y1 < vValue + vOffset)
        vValue = Math.max(0, y1 - vOffset);
    else if (vValue < vUpper - vPageSize && y2 > vValue + vPageSize - vOffset)
        vValue = Math.min(vUpper - vPageSize, y2 + vOffset - vPageSize);

    if (x1 < hValue + hOffset)
        hValue = Math.max(0, x1 - hOffset);
    else if (hValue < hUpper - hPageSize && x2 > hValue + hPageSize - hOffset)
        hValue = Math.min(hUpper - hPageSize, x2 + hOffset - hPageSize);

    if (vValue !== vValue0) {
        vAdjustment.ease(vValue, {
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            duration: SCROLL_TIME,
        });
    }

    if (hValue !== hValue0) {
        hAdjustment.ease(hValue, {
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            duration: SCROLL_TIME,
        });
    }

    return [hValue - hValue0, vValue - vValue0];
}
