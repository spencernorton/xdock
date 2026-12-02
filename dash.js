// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    GLib,
    GObject,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    AppFavorites,
    Dash,
    DND,
    Main,
} from './dependencies/shell/ui.js';

import {
    Config,
    Util,
} from './dependencies/shell/misc.js';

import {
    AppIcons,
    AppLauncher,
    Docking,
    Motion,
    Theming,
    Utils,
} from './imports.js';

import {animationsEnabled} from './animationSettings.js';
import {IconAnimator} from './iconAnimator.js';
import {IconDropAnimation} from './iconDropAnimation.js';

// module "Dash" did not export DASH_ANIMATION_TIME in old versions
// so we just define it like it is defined in Dash;
// taken from https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/main/js/ui/dash.js
const DASH_ANIMATION_TIME = Dash.DASH_ANIMATION_TIME ?? 200;
// `Util` binds misc/util.js, which has never exported SCROLL_TIME -- the value
// lives as a non-exported const in misc/animationUtils.js. Reading it off the
// namespace yields undefined, and `ease()` floors an undefined duration to 0,
// so the scroll became a hard jump with the easing mode silently discarded.
// Same `??` shape as DASH_ANIMATION_TIME above: if a future Shell exports it,
// we pick theirs up; otherwise we use upstream's own value.
const SCROLL_TIME = Util.SCROLL_TIME ?? 100;
const DASH_VISIBILITY_TIMEOUT = 3;

const Labels = Object.freeze({
    SHOW_MOUNTS: Symbol('show-mounts'),
    FIRST_LAST_CHILD_WORKAROUND: Symbol('first-last-child-workaround'),
});

/**
 * Extend DashItemContainer
 *
 * - set label position based on dash orientation
 *
 */
const DockDashItemContainer = GObject.registerClass(
class DockDashItemContainer extends Dash.DashItemContainer {
    _init(position) {
        super._init();

        Utils.deferActorDestroy(this.label);
        this.label?.add_style_class_name(Theming.PositionStyleClass[position]);
        if (Docking.DockManager.settings.customThemeShrink)
            this.label?.add_style_class_name('shrink');
        AppIcons.trackItemDestroyed(this);
        this._magnifyScale = 1;
        this._magnifyHorizontal = position === St.Side.TOP || position === St.Side.BOTTOM;
    }

    // Magnification reserves its room through allocation, never through a
    // transform on this reactive container: a scaled reactive actor picks
    // somewhere other than where layout put it (measured; see appIcons.js),
    // while a wider allocation is simply where the icon is. The visible
    // growth is painted by the child's clone in the ui group.
    setMagnifyScale(scale) {
        const quantized = Math.round(scale * 1000) / 1000;
        if (quantized === this._magnifyScale)
            return;
        this._magnifyScale = quantized;
        this.child?.setMagnifyScale?.(quantized);
        this.queue_relayout();
    }

    getMagnifyAxisCenter() {
        const actor = this.child?.icon?._iconBin ?? this;
        const [x, y] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        return this._magnifyHorizontal ? x + width / 2 : y + height / 2;
    }

    setMagnifyTranslation(value) {
        if (this._magnifyHorizontal)
            this.translation_x = value;
        else
            this.translation_y = value;
        if (this.label?.visible)
            this.syncLabelPosition();
    }

    vfunc_get_preferred_width(forHeight) {
        const [min, nat] = super.vfunc_get_preferred_width(forHeight);
        return this._magnifyHorizontal && this._magnifyScale !== 1
            ? [min * this._magnifyScale, nat * this._magnifyScale] : [min, nat];
    }

    vfunc_get_preferred_height(forWidth) {
        const [min, nat] = super.vfunc_get_preferred_height(forWidth);
        return !this._magnifyHorizontal && this._magnifyScale !== 1
            ? [min * this._magnifyScale, nat * this._magnifyScale] : [min, nat];
    }

    showLabel() {
        return AppIcons.itemShowLabel.call(this);
    }

    // Keeps a showing label on the magnified icon as it grows, shrinks and
    // is pushed along by its neighbours.
    syncLabelPosition() {
        if (this._itemDestroyed || !this.label?.visible || !this._labelText || !this.has_allocation() ||
            !this.label.get_stage())
            return;
        const [x, y] = AppIcons.itemPlaceLabel.call(this);
        this.label.set_position(x, y);
    }

    // we override the method show taken from:
    // https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/main/js/ui/dash.js
    // in order to apply a little modification at the end of the animation
    // which makes sure that the icon background is not blurry
    show(animate) {
        if (this.child == null)
            return;

        this.ease({
            scale_x: 1,
            scale_y: 1,
            opacity: 255,
            duration: animate ? DASH_ANIMATION_TIME : 0,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                // when the animation is ended, we simulate
                // a hover to gain back focus and unblur the
                // background
                this.set_hover(true);
            },
        });
    }
});

const DockDashIconsBox = GObject.registerClass(
class DockDashIconsBox extends St.BoxLayout {
    vfunc_allocate(box) {
        super.vfunc_allocate(box);
        this._delegate?._syncMagnifyLayout();
    }
});

const DockDashIconsVerticalLayout = GObject.registerClass(
    class DockDashIconsVerticalLayout extends Clutter.BoxLayout {
        _init() {
            super._init({
                orientation: Clutter.Orientation.VERTICAL,
            });
        }

        vfunc_get_preferred_height(container, forWidth) {
            const [natHeight] = super.vfunc_get_preferred_height(container, forWidth);
            return [natHeight, 0];
        }
    });


const baseIconSizes = [16, 22, 24, 32, 48, 64, 96, 128];

/**
 * This class is a fork of the upstream dash class (ui.dash.js)
 *
 * Summary of changes:
 * - disconnect global signals adding a destroy method;
 * - play animations even when not in overview mode
 * - set a maximum icon size
 * - show running and/or favorite applications
 * - hide showApps label when the custom menu is shown.
 * - add scrollview
 *   ensure actor is visible on keyfocus inseid the scrollview
 * - add 128px icon size, might be useful for hidpi display
 * - sync minimization application target position.
 * - keep running apps ordered.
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
        // Initialize icon variables and size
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

        this._dragPlaceholder = null;
        this._dragPlaceholderPos = -1;
        this._animatingPlaceholdersCount = 0;
        this._iconDrop = new IconDropAnimation();
        this._dropAppId = null;
        this._magnifyVisible = false;
        this._magnifyCursorTracker = null;
        this._magnifyCursorId = 0;
        this._magnifyPointer = null;
        this._magnifyInfluence = 0;
        this._magnifyFreezes = new Set();
        this._magnifyRebasePending = false;
        this._magnifyRest = null;
        this._magnifyTimeline = null;
        this._magnifyRebasing = false;
        this._magnifyLayoutId = 0;
        this._magnifyStageX = NaN;
        this._magnifyStageY = NaN;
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
            vscrollbar_policy: this._isHorizontal ?  St.PolicyType.NEVER : St.PolicyType.EXTERNAL,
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
        this._box = new DockDashIconsBox({
            orientation,
            clip_to_allocation: false,
            ...!this._isHorizontal ? {layout_manager: new DockDashIconsVerticalLayout()} : {},
            x_align: rtl ? Clutter.ActorAlign.END : Clutter.ActorAlign.START,
            y_align: this._isHorizontal ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
            y_expand: !this._isHorizontal,
            x_expand: this._isHorizontal,
        });
        this._box._delegate = this;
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
        this._hookUpLabel(this._showAppsIcon);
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
                this._rebaseMagnify();
                this._queueRedisplay();
            });
        this.connect('notify::mapped', () => this._syncMagnify());
        // An icon's menu holds the dock as it is, magnified or not, wherever
        // the pointer goes; once it has closed the row follows the pointer
        // again, easing back to rest if it has left the dock. This is how the
        // macOS Dock treats its menus. The menu opens past the magnified icon
        // (see DockAbstractAppIcon._clearMagnifiedIcon). The launcher holds
        // the dock the same way (appLauncher.js).
        this._magnifyReleases = new Map();
        const rebaseMagnifyForIcon = (_box, child) => {
            // Redisplay temporarily removes the separator even when every
            // icon stays put. Ignore that transient toggle, but rebase on
            // icon and drag-placeholder membership changes.
            if (child.setMagnifyScale || child !== this._separator)
                this._rebaseMagnify();
        };
        this._box.connectObject('child-added', rebaseMagnifyForIcon,
            'child-removed', rebaseMagnifyForIcon,
            'notify::allocation', () => {
                // The animation changes allocations itself. Keep the resting
                // geometry stable until the whole row has shrunk again.
                if (this._magnifyInfluence === 0 && !this._magnifyTimeline?.is_playing())
                    this._magnifyRest = null;
            }, this);
    }

    vfunc_get_preferred_height(forWidth) {
        // Overview can request the replacement dash during startup, before
        // LayoutManager adds its dock to the stage. St cannot resolve a theme
        // node until then; the first staged allocation measures it again.
        if (!this.get_stage())
            return [0, 0];
        const [minHeight, natHeight] = super.vfunc_get_preferred_height.call(this, forWidth);
        if (!this._isHorizontal && this._maxHeight !== -1 && natHeight > this._maxHeight)
            return [minHeight, this._maxHeight];
        else
            return [minHeight, natHeight];
    }

    vfunc_get_preferred_width(forHeight) {
        if (!this.get_stage())
            return [0, 0];
        const [minWidth, natWidth] = super.vfunc_get_preferred_width.call(this, forHeight);
        if (this._isHorizontal && this._maxWidth !== -1 && natWidth > this._maxWidth)
            return [minWidth, this._maxWidth];
        else
            return [minWidth, natWidth];
    }

    get _container() {
        return this._dashContainer;
    }

    _onDestroy() {
        [...this._magnifyReleases.values()].forEach(cancel => cancel());
        this._magnifyVisible = false;
        this._disconnectMagnifyCursor();
        this._iconDrop.cancel();
        this._cancelMagnifyLayout();
        this._magnifyTimeline?.stop();
        this._magnifyTimeline?.disconnectObject(this);
        this._magnifyTimeline = null;
        this._magnifyRest = null;
        this.iconAnimator.destroy();

        if (this._requiresVisibilityTimeout) {
            GLib.source_remove(this._requiresVisibilityTimeout);
            delete this._requiresVisibilityTimeout;
        }

        if (this._ensureActorVisibilityTimeoutId) {
            GLib.source_remove(this._ensureActorVisibilityTimeoutId);
            delete this._ensureActorVisibilityTimeoutId;
        }
    }


    _onItemDragBegin(...args) {
        // Shell's placeholder maths assumes uniform item widths, so
        // magnification must be back at rest before the first drag motion.
        this._magnifyFreezes.add('drag');
        this._iconDrop.cancel();
        this._resetMagnify();
        return Dash.Dash.prototype._onItemDragBegin?.call(this, ...args);
    }

    _onItemDragCancelled(...args) {
        const placeholder = this._dragPlaceholder;
        const ret = Dash.Dash.prototype._onItemDragCancelled?.call(this, ...args);
        this.releaseMagnify('drag', placeholder ? [placeholder] : []);
        return ret;
    }

    _onItemDragEnd(...args) {
        const placeholder = this._dragPlaceholder;
        const ret = Dash.Dash.prototype._onItemDragEnd?.call(this, ...args);
        this.releaseMagnify('drag', placeholder ? [placeholder] : []);
        return ret;
    }

    _endItemDrag(...args) {
        return Dash.Dash.prototype._endItemDrag?.call(this, ...args);
    }

    _onItemDragMotion(...args) {
        return Dash.Dash.prototype._onItemDragMotion?.call(this, ...args);
    }

    _appIdListToHash(...args) {
        return Dash.Dash.prototype._appIdListToHash?.call(this, ...args);
    }

    _queueRedisplay(...args) {
        return Dash.Dash.prototype._queueRedisplay?.call(this, ...args);
    }

    _hookUpLabel(...args) {
        return Dash.Dash.prototype._hookUpLabel?.call(this, ...args);
    }

    _syncLabel(...args) {
        return Dash.Dash.prototype._syncLabel?.call(this, ...args);
    }

    _clearDragPlaceholder(...args) {
        return Dash.Dash.prototype._clearDragPlaceholder?.call(this, ...args);
    }

    _clearEmptyDropTarget(...args) {
        return Dash.Dash.prototype._clearEmptyDropTarget?.call(this, ...args);
    }

    handleDragOver(source, actor, x, y, time) {
        let ret;
        if (this._isHorizontal) {
            ret = Dash.Dash.prototype.handleDragOver?.call(this, source, actor, x, y, time);

            if (ret === DND.DragMotionResult.CONTINUE)
                return ret;
        } else {
            const propertyInjections = new Utils.PropertyInjectionsHandler();
            try {
                propertyInjections.add(this._box, 'width', {
                    get: () => this._box.get_children().reduce((a, c) => a + c.height, 0),
                });

                if (this._dragPlaceholder) {
                    propertyInjections.add(this._dragPlaceholder, 'width', {
                        get: () => this._dragPlaceholder.height,
                    });
                }

                ret = Dash.Dash.prototype.handleDragOver?.call(this, source, actor, y, x, time);
            } finally {
                propertyInjections.destroy();
            }

            if (ret === DND.DragMotionResult.CONTINUE)
                return ret;

            if (this._dragPlaceholder) {
                this._dragPlaceholder.child.set_width(this.iconSize / 2);
                this._dragPlaceholder.child.set_height(this.iconSize);

                let pos = this._dragPlaceholderPos;
                if (this._isHorizontal &&
                    Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
                    pos = this._box.get_children().length - 1 - pos;

                if (pos !== this._dragPlaceholderPos) {
                    this._dragPlaceholderPos = pos;
                    this._box.set_child_at_index(this._dragPlaceholder,
                        this._dragPlaceholderPos);
                }
            }
        }

        if (this._dragPlaceholder) {
            // Ensure the next and previous icon are visible when moving the
            // placeholder (we're assuming there's room for both of them)
            const children = this._box.get_children();
            if (this._dragPlaceholderPos > 0) {
                ensureActorVisibleInScrollView(this._scrollView,
                    children[this._dragPlaceholderPos - 1]);
            }

            if (this._dragPlaceholderPos >= -1 &&
                this._dragPlaceholderPos < children.length - 1) {
                ensureActorVisibleInScrollView(this._scrollView,
                    children[this._dragPlaceholderPos + 1]);
            }
        }

        return ret;
    }

    acceptDrop(source, actor, x, y, time) {
        // A fast release can arrive before Shell's queued drag-hover has run
        // after the launcher closes. Native acceptDrop reports success without
        // pinning when there is no placeholder, so establish it at the actual
        // drop coordinates first, through the ordinary native policy gates.
        const fromLauncher = source instanceof AppLauncher.LauncherAppIcon;
        if (fromLauncher)
            this.handleDragOver(source, actor, x, y, time);
        const hasSlot = !!this._dragPlaceholder;
        const accepted = Dash.Dash.prototype.acceptDrop?.call(this, source, actor, x, y, time);
        if (accepted && hasSlot && actor !== source) {
            const id = source.app.get_id();
            const getDestination = () => this.getAppIcons()
                .find(icon => icon.app.get_id() === id)?.getDragActorSource();
            if (this._iconDrop.start(actor, getDestination, {
                onStopped: () => {
                    this._dropAppId = null;
                    this.releaseMagnify(this._iconDrop);
                },
            })) {
                this._dropAppId = id;
                this.holdMagnify(this._iconDrop);
                const destination = getDestination();
                if (destination)
                    this._iconDrop.blendDockIcon(destination);
            }
        }
        // A release can also beat the launcher's queued close. The source tree
        // remains alive until Shell finishes the drag, just as on handoff.
        if (accepted && fromLauncher)
            source._launcher?.close({animate: false});
        return accepted;
    }

    setMagnifyVisible(visible) {
        this._magnifyVisible = visible;
        this._syncMagnify();
    }

    invalidateMagnifyGeometry() {
        this._rebaseMagnify();
    }

    _syncMagnify() {
        const {settings} = Docking.DockManager;
        // A scrolling dock (fixed icon size) would fight its own scrollbar:
        // growing an item moves the content under the pointer.
        const enabled = this._magnifyVisible && this.mapped &&
            settings.magnifyIcons && !settings.iconSizeFixed;
        if (enabled && !this._magnifyCursorTracker) {
            // Mutter reports core pointer motion here even over Wayland
            // clients, which can consume it before Clutter actors see it.
            // The enlarged clone stays non-reactive outside the dock.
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

    _resetMagnify() {
        const wasActive = this._magnifyInfluence > 0 || this._magnifyTimeline?.is_playing();
        this._magnifyRebasePending = false;
        this._cancelMagnifyLayout();
        this._magnifyTimeline?.stop();
        this._magnifyRest = null;
        this._magnifyRebasing = false;
        this._magnifyInfluence = 0;
        this._magnifyPointer = null;
        this._magnifyStageX = NaN;
        this._magnifyStageY = NaN;
        for (const child of this._box.get_children()) {
            child.setMagnifyTranslation?.(0);
            if (wasActive) {
                child.setMagnifyScale?.(1);
                child.child?.updateIconGeometry?.();
            }
        }
    }

    // Holds the row exactly as it is painted, including part-way through an
    // approach: the frame clock stops, and pointer samples are ignored until
    // the last hold is released.
    /**
     * Hold the row exactly as it is painted, including part-way through an
     * approach: the frame clock stops and pointer samples are ignored until
     * every hold is released.
     *
     * @param {*} reason identifies the hold, such as the popup that took it
     */
    holdMagnify(reason) {
        this._magnifyReleases.get(reason)?.();
        this._magnifyFreezes.add(reason);
        this._magnifyTimeline?.stop();
    }

    /**
     * Release a hold once `popups` have finished hiding. A popup is anchored
     * to the dock, so a row easing back under one that is still fading out
     * would carry it along, and it shakes as it tries to follow.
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
        if (!this._magnifyFreezes.delete(reason) || this._magnifyFreezes.size)
            return;
        if (this._magnifyRebasePending) {
            this._magnifyRebasePending = false;
            this._rebaseMagnify();
            return;
        }
        // The pointer may not move again; sample where it is now. A dock
        // that hid meanwhile has already released the cursor.
        if (!this._magnifyCursorTracker)
            return;
        this._magnifyStageX = NaN;
        this._magnifyStageY = NaN;
        if (this._magnifyInfluence === 0 && this._hasMagnifyTransitionBlocker()) {
            this._magnifyRest = null;
            if (!this._magnifyLayoutId)
                this._resumeMagnifyAfterLayout();
            return;
        }
        this._magnifyOnPointer();
    }

    _hasMagnifyTransitionBlocker() {
        return Boolean(this._dragPlaceholder) ||
            this._animatingPlaceholdersCount > 0 ||
            (this._showAppsIcon.visible &&
                Boolean(this._showAppsIcon.get_transition('scale-x') ||
                    this._showAppsIcon.get_transition('scale-y'))) ||
            this._box.get_children().some(child => child.visible &&
                (child.animatingOut ||
                 Boolean(child.get_transition('scale-x') || child.get_transition('scale-y'))));
    }

    _hasMagnifyLayoutBlocker() {
        return !this._box.has_allocation() ||
            this._hasMagnifyTransitionBlocker() ||
            this._box.get_children().some(child => child.visible && !child.has_allocation());
    }

    _rebaseMagnify() {
        // A held, magnified row keeps its snapshot until it is released:
        // dropping it here would leave the icons magnified with nothing to
        // ease them back.
        if (this._magnifyFreezes.size && !this._magnifyFreezes.has('drag') &&
            this._magnifyInfluence > 0) {
            this._magnifyRebasePending = true;
            return;
        }
        if (!this._magnifyCursorTracker || this._magnifyFreezes.size) {
            this._magnifyRest = null;
            return;
        }

        // Ease the live icons back before measuring the changed row. A
        // snapshot taken while they are still enlarged would count growth
        // as resting space and make the row jump on subsequent motion.
        if (this._magnifyInfluence > 0) {
            this._magnifyRebasing = true;
            this._startMagnifyTimeline();
        } else if (!this._magnifyLayoutId) {
            this._resetMagnify();
            this._resumeMagnifyAfterLayout();
        }
    }

    _resumeMagnifyAfterLayout() {
        // The box can keep the same allocation when a child changes. Wait
        // for layout and sample the pointer even if it hasn't moved.
        this._magnifyLayoutId = global.stage.connect('after-paint', () => {
            if (this._hasMagnifyLayoutBlocker())
                return;
            this._cancelMagnifyLayout();
            this._magnifyOnPointer();
        });
        this.queue_redraw();
    }

    _cancelMagnifyLayout() {
        if (this._magnifyLayoutId) {
            global.stage.disconnect(this._magnifyLayoutId);
            this._magnifyLayoutId = 0;
        }
    }

    get _magnifyLimit() {
        const limit = this._isHorizontal ? this._maxWidth : this._maxHeight;
        return limit > 0 ? limit : Infinity;
    }

    _magnifyOnPointer() {
        if (this._magnifyFreezes.size || this._magnifyLayoutId)
            return;
        const [x, y] = global.get_pointer();
        if (x === this._magnifyStageX && y === this._magnifyStageY)
            return;

        if (this._magnifyInfluence === 0 && !this._magnifyTimeline?.is_playing()) {
            if (this._hasMagnifyTransitionBlocker()) {
                this._magnifyRest = null;
                this._resumeMagnifyAfterLayout();
                return;
            }
            this._magnifyRest ??= this._captureMagnifyRest();
            if (!this._magnifyRest ||
                this._magnifyLimit - this._magnifyRest.outside <= this._magnifyRest.total ||
                !this._isMagnifyHit(x, y, this._magnifyRest))
                return;
        }

        this._magnifyStageX = x;
        this._magnifyStageY = y;
        this._startMagnifyTimeline();
    }

    _startMagnifyTimeline() {
        if (this._magnifyTimeline?.is_playing())
            return;
        if (!this._magnifyTimeline) {
            this._magnifyTimeline = new Clutter.Timeline({
                actor: this, duration: 1000, repeat_count: -1,
            });
            this._magnifyTimeline.connectObject('new-frame', timeline => {
                // Clutter reports zero on the first frame. Count the time
                // since the motion arrived so it can affect that frame too.
                const elapsed = this._magnifyStartedAt
                    ? (GLib.get_monotonic_time() - this._magnifyStartedAt) / 1000
                    : timeline.get_delta();
                this._magnifyStartedAt = 0;
                const dtMs = Math.min(Math.max(1, elapsed), 100);
                if (!this._magnifyStep(dtMs))
                    timeline.stop();
            }, this);
        }
        this._magnifyStartedAt = GLib.get_monotonic_time();
        this._magnifyTimeline.start();
    }

    _isMagnifyHit(x, y, rest) {
        const axis = this._isHorizontal ? x : y;
        const across = this._isHorizontal ? y : x;
        return axis >= rest.axisStart - rest.pitch / 2 &&
            axis <= rest.axisStart + rest.total + rest.pitch / 2 &&
            across >= rest.acrossStart - rest.acrossOverflow &&
            across <= rest.acrossStart + rest.acrossSize + rest.acrossOverflow;
    }

    // Runs once per compositor frame while approaching a new target. The
    // timeline stops after settling, even with the pointer still on the dock.
    _magnifyStep(dtMs) {
        const rest = this._magnifyRest;
        if (!rest)
            return false;

        const {settings} = Docking.DockManager;
        const duration = animationsEnabled() ? settings.magnifyDuration : 0;
        const x = this._magnifyStageX;
        const y = this._magnifyStageY;
        const axis = this._isHorizontal ? x : y;
        const rebasing = this._magnifyRebasing;
        const inside = !rebasing && this._isMagnifyHit(x, y, rest);

        const previousInfluence = this._magnifyInfluence;
        this._magnifyInfluence = Motion.planMagnifyApproach(
            this._magnifyInfluence, inside ? 1 : 0, duration, dtMs);
        if (inside) {
            const target = axis - rest.axisStart;
            this._magnifyPointer = this._magnifyPointer === null
                ? target
                : Motion.planMagnifyApproach(this._magnifyPointer, target, duration, dtMs, 0.125);
        }
        if (this._magnifyInfluence === 0) {
            this._resetMagnify();
            if (rebasing)
                this._resumeMagnifyAfterLayout();
            return false;
        }

        const scales = Motion.planMagnification({
            centers: rest.centers,
            itemSize: rest.pitch,
            sizes: rest.sizes,
            pointer: this._magnifyPointer,
            influence: this._magnifyInfluence,
            maxScale: settings.magnifyMaxScale,
            rangeFactor: settings.magnifyRangeFactor,
            maxTotal: this._magnifyLimit - rest.outside,
            restTotal: rest.total,
        }, rest.scales);
        // Removed actors can still be in the snapshot during the fade.
        const liveItems = rebasing ? new Set(this._box.get_children()) : null;
        rest.items.forEach((item, i) => {
            const scale = scales[i];
            if (liveItems && !liveItems.has(item))
                return;
            // If membership changed, the old row no longer has a shared
            // center. Ease its remaining corrections away with the growth.
            if (rebasing && previousInfluence > 0) {
                const translation = this._isHorizontal ? item.translation_x : item.translation_y;
                item.setMagnifyTranslation(translation * this._magnifyInfluence / previousInfluence);
            }
            if (scale > 1 || item._magnifyScale !== 1)
                item.setMagnifyScale(scale);
        });
        return this._magnifyInfluence !== (inside ? 1 : 0) ||
            (inside && this._magnifyPointer !== axis - rest.axisStart);
    }

    _syncMagnifyLayout() {
        const rest = this._magnifyRest;
        if (!rest || this._magnifyInfluence === 0)
            return;

        let liveCount = 0;
        for (const item of this._box.get_children()) {
            if (!item.visible || !item.setMagnifyScale)
                continue;
            if (!rest.members.has(item))
                return;
            liveCount++;
        }
        if (liveCount !== rest.items.length)
            return;

        // BoxLayout rounds widths and each following position to whole
        // pixels. Keep its input allocations, then correct the complete
        // item to the continuous center, including the running indicator.
        Motion.planMagnifyOffsets(rest.sizes, rest.scales, rest.order,
            rest.anchor, rest.offsets);
        for (const index of rest.order) {
            const item = rest.items[index];
            const target = rest.axisStart + rest.centers[index] + rest.offsets[index];
            const current = item.getMagnifyAxisCenter();
            const previous = this._isHorizontal ? item.translation_x : item.translation_y;
            item.setMagnifyTranslation(previous + target - current);
        }
    }

    _captureMagnifyRest() {
        if (this._hasMagnifyTransitionBlocker())
            return null;
        const items = this._box.get_children().filter(c => c.setMagnifyScale && c.visible);
        if (!items.length || !this._box.get_stage())
            return null;

        const boxes = items.map(item => item.get_allocation_box());
        const sizes = boxes.map(box => {
            return this._isHorizontal ? box.get_width() : box.get_height();
        });
        if (sizes.some(size => !(size > 0)))
            return null;
        const contentStart = Math.min(...boxes.map(box => this._isHorizontal ? box.x1 : box.y1));
        const contentEnd = Math.max(...boxes.map(box => this._isHorizontal ? box.x2 : box.y2));
        const total = contentEnd - contentStart;
        const axisCenters = items.map(item => item.getMagnifyAxisCenter());
        const pitch = axisCenters.length > 1
            ? Math.abs(axisCenters.at(-1) - axisCenters[0]) / (axisCenters.length - 1)
            : sizes[0];
        if (!(pitch > 0))
            return null;

        const [boxW, boxH] = this._box.get_transformed_size();
        // Allocation getters may finish a pending layout. Read the stage
        // origin afterwards so all parts of the snapshot use that layout.
        const [stageX, stageY] = this._box.get_transformed_position();
        const {settings} = Docking.DockManager;
        const axisStart = (this._isHorizontal ? stageX : stageY) + contentStart;
        const centers = axisCenters.map(center => center - axisStart);
        const order = centers.map((_center, index) => index)
            .sort((a, b) => centers[a] - centers[b]);
        const anchoredAtStart = settings.dockExtended && !settings.alwaysCenterIcons;
        const rtl = this._isHorizontal &&
            Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        // Bypass the extended dock's explicit size to measure the resting
        // content, including Show Apps and the surrounding theme padding.
        const layout = this._dashContainer.get_layout_manager();
        const node = this._dashContainer.get_theme_node();
        let [minimum, natural] = this._isHorizontal
            ? layout.get_preferred_width(this._dashContainer, -1)
            : layout.get_preferred_height(this._dashContainer, -1);
        [minimum, natural] = this._isHorizontal
            ? node.adjust_preferred_width(minimum, natural)
            : node.adjust_preferred_height(minimum, natural);
        const acrossOverflow = pitch * Math.max(0, settings.magnifyMaxScale - 1);
        return {
            items,
            members: new Set(items),
            centers,
            sizes,
            order,
            anchor: anchoredAtStart ? Number(rtl) : 0.5,
            offsets: new Array(items.length),
            outside: Math.max(0, natural - total),
            scales: new Array(items.length),
            pitch,
            total,
            axisStart,
            acrossStart: this._isHorizontal ? stageY : stageX,
            acrossSize: this._isHorizontal ? boxH : boxW,
            // A magnified icon overflows the dock towards the screen
            // interior; the pointer standing on that overflow is still
            // "on the dock" or magnification collapses under it.
            acrossOverflow,
        };
    }

    _onWindowDragBegin(...args) {
        return Dash.Dash.prototype._onWindowDragBegin?.call(this, ...args);
    }

    _onWindowDragEnd(...args) {
        return Dash.Dash.prototype._onWindowDragEnd?.call(this, ...args);
    }

    _onScrollEvent(actor, event) {
        // If scroll is not used because the icon is resized, let the scroll event propagate.
        if (!Docking.DockManager.settings.iconSizeFixed)
            return Clutter.EVENT_PROPAGATE;

        // reset timeout to avid conflicts with the mousehover event
        this._ensureItemVisibility(null);

        // Skip to avoid double events mouse
        if (event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_STOP;


        let adjustment, delta = 0;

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

        // TODO: Remove this if possible.
        if (Number.isNaN(value))
            adjustment.set_value(delta);
        else
            adjustment.set_value(value + delta);

        return Clutter.EVENT_STOP;
    }

    _ensureItemVisibility(actor) {
        // Clear any pending timeout and its actor 'destroy' handler first, so the
        // handler isn't leaked on the hover-out path or orphaned when a new hover
        // replaces a still-pending one.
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

        appIcon.connectObject('menu-state-changed', (_, opened) => {
            this._itemMenuStateChanged(item, opened);
        }, this);

        const item = new DockDashItemContainer(this._position);
        item.setChild(appIcon);

        appIcon.connectObject('notify::hover', a => this._ensureItemVisibility(a), this);
        appIcon.connectObject('clicked', actor => {
            ensureActorVisibleInScrollView(this._scrollView, actor);
        }, this);

        appIcon.connectObject('key-focus-in', actor => {
            const [xShift, yShift] = ensureActorVisibleInScrollView(this._scrollView, actor);

            // This signal is triggered also by mouse click. The popup menu is opened at the original
            // coordinates. Thus correct for the shift which is going to be applied to the scrollview.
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

        // Override default AppIcon label_actor, now the
        // accessible_name is set at DashItemContainer.setLabelText
        appIcon.label_actor = null;
        item.setLabelText(app.get_name());

        appIcon.icon.setIconSize(this.iconSize);
        this._hookUpLabel(item, appIcon);

        const updateGeometryIfSettled = () => {
            if (this._magnifyInfluence > 0 || this._magnifyTimeline?.is_playing())
                return;
            appIcon.updateIconGeometry();
        };
        item.connectObject('notify::allocation', updateGeometryIfSettled,
            'notify::translation-x', updateGeometryIfSettled,
            'notify::translation-y', updateGeometryIfSettled, appIcon);

        return item;
    }

    _requireVisibility() {
        this.requiresVisibility = true;

        if (this._requiresVisibilityTimeout)
            GLib.source_remove(this._requiresVisibilityTimeout);

        this._requiresVisibilityTimeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            DASH_VISIBILITY_TIMEOUT, () => {
                this._requiresVisibilityTimeout = 0;
                this.requiresVisibility = false;
            });
    }

    /**
     * Return an array with the "proper" appIcons currently in the dash
     */
    getAppIcons() {
        // Only consider children which are "proper"
        // icons (i.e. ignoring drag placeholders) and which are not
        // animating out (which means they will be destroyed at the end of
        // the animation)
        const iconChildren = this._box.get_children().filter(actor => {
            return actor.child &&
                   !!actor.child.icon &&
                   !actor.animatingOut;
        });

        const appIcons = iconChildren.map(actor => {
            return actor.child;
        });

        return appIcons;
    }

    _itemMenuStateChanged(item, opened) {
        Dash.Dash.prototype._itemMenuStateChanged?.call(this, item, opened);

        if (opened) {
            this.holdMagnify(item);
        } else {
            const icon = item.child;
            this.releaseMagnify(item,
                [item._menu?.actor, icon?._menu?.actor, icon?._previewMenu?.actor]);
        }

        if (opened) {
            this.emit('menu-opened');
        } else {
            // I want to listen from outside when a menu is closed. I used to
            // add a custom signal to the appIcon, since gnome 3.8 the signal
            // calling this callback was added upstream.
            this.emit('menu-closed');
        }
    }

    _adjustIconSize() {
        // For the icon size, we only consider children which are "proper"
        // icons (i.e. ignoring drag placeholders) and which are not
        // animating out (which means they will be destroyed at the end of
        // the animation)
        const iconChildren = this._box.get_children().filter(actor => {
            return actor.child &&
                   actor.child._delegate &&
                   actor.child._delegate.icon &&
                   !actor.animatingOut;
        });

        iconChildren.push(this._showAppsIcon);

        if (this._maxWidth === -1 && this._maxHeight === -1)
            return;

        // Check if the container is present in the stage. This avoids critical
        // errors when unlocking the screen
        if (!this._container.get_stage())
            return;

        const themeNode = this._dashContainer.get_theme_node();
        const maxAllocation = new Clutter.ActorBox({
            x1: 0,
            y1: 0,
            x2: this._isHorizontal ? this._maxWidth : 42 /* whatever */,
            y2: this._isHorizontal ? 42 : this._maxHeight,
        });
        const maxContent = themeNode.get_content_box(maxAllocation);
        let availSpace;
        if (this._isHorizontal)
            availSpace = maxContent.get_width();
        else
            availSpace = maxContent.get_height();

        const spacing = themeNode.get_length('spacing');

        const [{child: firstButton}] = iconChildren;
        const {child: firstIcon} = firstButton?.icon ?? {child: null};

        // if no icons there's nothing to adjust
        if (!firstIcon)
            return;

        // Enforce valid spacings during the size request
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
            // Subtract icon padding and box spacing from the available width
            availSpace -= effectiveCount * (buttonWidth - iconWidth) +
                           (iconChildren.length - 1) * spacing;

            if (this._separator) {
                const [, , separatorWidth] = this._separator.get_preferred_size();
                availSpace -= separatorWidth + spacing;
            }
        } else {
            // Subtract icon padding and box spacing from the available height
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
        this._rebaseMagnify();
        this.iconSize = newIconSize;
        this.emit('icon-size-changed');

        const scale = oldIconSize / newIconSize;
        for (let i = 0; i < iconChildren.length; i++) {
            const {icon} = iconChildren[i].child._delegate;

            // Set the new size immediately, to keep the icons' sizes
            // in sync with this.iconSize
            icon.setIconSize(this.iconSize);

            // Don't animate the icon size change when the overview
            // is transitioning, not visible or when initially filling
            // the dash
            if (!Main.overview.visible || Main.overview.animationInProgress ||
                !this._shownInitially)
                continue;

            const [targetWidth, targetHeight] = icon.icon.get_size();

            // Scale the icon's texture to the previous size and
            // tween to the new size
            icon.icon.set_size(icon.icon.width * scale,
                icon.icon.height * scale);

            icon.icon.ease({
                width: targetWidth,
                height: targetHeight,
                duration: DASH_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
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
        if (dockManager.settings.dockExtended) {
            if (!this._isHorizontal) {
                this._scrollView.yAlign = dockManager.settings.alwaysCenterIcons
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
            } else {
                this._scrollView.xAlign = dockManager.settings.alwaysCenterIcons
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
            }
        }

        if (settings.isolateWorkspaces ||
            settings.isolateMonitors) {
            // When using isolation, we filter out apps that have no windows in
            // the current workspace
            const monitorIndex = this._monitorIndex;
            running = running.filter(app =>
                AppIcons.getInterestingWindows(app.get_windows(), monitorIndex).length);
        }

        const children = this._box.get_children().filter(actor => {
            return actor.child &&
                   actor.child._delegate &&
                   actor.child._delegate.app;
        });
        // Apps currently in the dash
        let oldApps = children.map(actor => actor.child._delegate.app);
        // Apps supposed to be in the dash
        const newApps = [];

        const {showFavorites} = settings;
        if (showFavorites)
            newApps.push(...Object.values(favorites));

        if (settings.showRunning) {
            // We reorder the running apps so that they don't change position on the
            // dash with every redisplay() call

            // First: add the apps from the oldApps list that are still running
            oldApps.forEach(oldApp => {
                const index = running.indexOf(oldApp);
                if (index > -1) {
                    const [app] = running.splice(index, 1);
                    if (!showFavorites || !(app.get_id() in favorites))
                        newApps.push(app);
                }
            });

            // Second: add the new apps
            running.forEach(app => {
                if (!showFavorites || !(app.get_id() in favorites))
                    newApps.push(app);
            });
        }

        this._signalsHandler.removeWithLabel(Labels.SHOW_MOUNTS);
        if (dockManager.removables) {
            this._signalsHandler.addWithLabel(Labels.SHOW_MOUNTS,
                dockManager.removables, 'changed', this._queueRedisplay.bind(this));
            dockManager.removables.getApps().forEach(removable => {
                if (!newApps.includes(removable))
                    newApps.push(removable);
            });
        } else {
            oldApps = oldApps.filter(app => !app.location || app.isTrash);
        }

        if (dockManager.trash) {
            const trashApp = dockManager.trash.getApp();
            if (!newApps.includes(trashApp))
                newApps.push(trashApp);
        } else {
            oldApps = oldApps.filter(app => !app.isTrash);
        }

        // Temporary remove the separator so that we don't compute to position icons
        const oldSeparatorPos = this._box.get_children().indexOf(this._separator);
        if (this._separator)
            this._box.remove_child(this._separator);

        // Figure out the actual changes to the list of items; we iterate
        // over both the list of items currently in the dash and the list
        // of items expected there, and collect additions and removals.
        // Moves are both an addition and a removal, where the order of
        // the operations depends on whether we encounter the position
        // where the item has been added first or the one from where it
        // was removed.
        // There is an assumption that only one item is moved at a given
        // time; when moving several items at once, everything will still
        // end up at the right position, but there might be additional
        // additions/removals (e.g. it might remove all the launchers
        // and add them back in the new order even if a smaller set of
        // additions and removals is possible).
        // If above assumptions turns out to be a problem, we might need
        // to use a more sophisticated algorithm, e.g. Longest Common
        // Subsequence as used by diff.

        const addedItems = [];
        const removedActors = [];

        let newIndex = 0;
        let oldIndex = 0;
        while (newIndex < newApps.length || oldIndex < oldApps.length) {
            const oldApp = oldApps.length > oldIndex ? oldApps[oldIndex] : null;
            const newApp = newApps.length > newIndex ? newApps[newIndex] : null;

            // No change at oldIndex/newIndex
            if (oldApp === newApp) {
                oldIndex++;
                newIndex++;
                continue;
            }

            // App removed at oldIndex
            if (oldApp && !newApps.includes(oldApp)) {
                removedActors.push(children[oldIndex]);
                oldIndex++;
                continue;
            }

            // App added at newIndex
            if (newApp && !oldApps.includes(newApp)) {
                addedItems.push({
                    app: newApp,
                    item: this._createAppItem(newApp),
                    pos: newIndex,
                });
                newIndex++;
                continue;
            }

            // App moved
            const nextApp = newApps.length > newIndex + 1
                ? newApps[newIndex + 1] : null;
            const insertHere = nextApp && nextApp === oldApp;
            const alreadyRemoved = removedActors.reduce((result, actor) => {
                const removedApp = actor.child._delegate.app;
                return result || removedApp === newApp;
            }, false);

            if (insertHere || alreadyRemoved) {
                const newItem = this._createAppItem(newApp);
                addedItems.push({
                    app: newApp,
                    item: newItem,
                    pos: newIndex + removedActors.length,
                });
                newIndex++;
            } else {
                removedActors.push(children[oldIndex]);
                oldIndex++;
            }
        }

        for (let i = 0; i < addedItems.length; i++) {
            this._box.insert_child_at_index(addedItems[i].item,
                addedItems[i].pos);
        }

        // An exiting icon stays in the box until its removal animation ends.
        if (removedActors.length)
            this._rebaseMagnify();
        for (let i = 0; i < removedActors.length; i++) {
            const item = removedActors[i];

            // Don't animate item removal when the overview is transitioning
            // or hidden
            if (!Main.overview.animationInProgress && item.child.app.get_id() !== this._dropAppId)
                item.animateOutAndDestroy();
            else
                item.destroy();
        }

        // Update separator
        const nFavorites = Object.keys(favorites).length;
        const nIcons = children.length + addedItems.length - removedActors.length;
        if (nFavorites > 0 && nFavorites < nIcons) {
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
            let pos = nFavorites + this._animatingPlaceholdersCount;
            if (this._dragPlaceholder)
                pos++;
            const removedFavorites = removedActors.filter(a =>
                children.indexOf(a) < oldSeparatorPos);
            pos += removedFavorites.length;
            this._box.insert_child_at_index(this._separator, pos);
        } else if (this._separator) {
            this._separator.destroy();
            this._separator = null;
        }
        const newSeparatorPos = this._separator
            ? this._box.get_children().indexOf(this._separator) : -1;
        if (newSeparatorPos !== oldSeparatorPos)
            this._rebaseMagnify();

        this._adjustIconSize();

        // Skip animations on first run when adding the initial set
        // of items, to avoid all items zooming in at once
        const animate = this._shownInitially &&
            !Main.layoutManager._startingUp;

        if (!this._shownInitially)
            this._shownInitially = true;

        for (const {app, item} of addedItems) {
            // Hide the image before its first paint. The sprite supplies
            // the entry motion, while the live item owns the indicator.
            const landing = app.get_id() === this._dropAppId;
            if (landing)
                this._iconDrop.blendDockIcon(item.child.getDragActorSource());
            item.show(animate && !landing);
        }

        // Workaround for https://bugzilla.gnome.org/show_bug.cgi?id=692744
        // Without it, StBoxLayout may use a stale size cache
        this._box.queue_relayout();

        // This will update the size, and the corresponding number for each icon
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
                // No overlay after 10
                icon.setNumberOverlay(-1);
            }
            icon.updateNumberOverlay();
        });
    }

    toggleNumberOverlay(activate) {
        const appIcons = this.getAppIcons();
        appIcons.forEach(icon => {
            icon.toggleNumberOverlay(activate);
        });
    }

    _initializeIconSize(maxSize) {
        const maxAllowed = baseIconSizes[baseIconSizes.length - 1];
        maxSize = Math.min(maxSize, maxAllowed);

        if (Docking.DockManager.settings.iconSizeFixed) {
            this._availableIconSizes = [maxSize];
        } else {
            this._availableIconSizes = baseIconSizes.filter(val => {
                return val < maxSize;
            });
            this._availableIconSizes.push(maxSize);
        }
    }

    setIconSize(maxSize, doNotAnimate) {
        this._initializeIconSize(maxSize);

        if (doNotAnimate)
            this._shownInitially = false;

        this._queueRedisplay();
    }

    /**
     * Reset the displayed apps icon to maintain the correct order when changing
     * show favorites/show running settings
     */
    resetAppIcons() {
        const children = this._box.get_children().filter(actor => {
            return actor.child &&
                   !!actor.child.icon;
        });
        for (let i = 0; i < children.length; i++) {
            const item = children[i];
            item.destroy();
        }

        // to avoid ugly animations, just suppress them like when dash is first loaded.
        this._shownInitially = false;
        this._redisplay();
    }

    get showAppsButton() {
        return this._showAppsIcon.toggleButton;
    }

    showShowAppsButton() {
        if (!this._showAppsIcon.visible) {
            this._rebaseMagnify();
            this._queueRedisplay();
        }
        this._showAppsIcon.visible = true;
        this._showAppsIcon.show(true);
        this.updateShowAppsButton();
    }

    hideShowAppsButton() {
        if (this._showAppsIcon.visible) {
            this._rebaseMagnify();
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
        if (this._maxWidth === maxWidth &&
            this._maxHeight === maxHeight)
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
            this._rebaseMagnify();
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

            if (Docking.DockManager.settings.showAppsAtTop)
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

            // This is indeed ugly, but we need to ensure that the last and first
            // visible widgets are re-computed by St, that is buggy because of a
            // mutter issue that is being fixed:
            // https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/2047
            if (!notifiedProperties.includes('first-child'))
                showAppsContainer.notify('first-child');
            if (!notifiedProperties.includes('last-child'))
                showAppsContainer.notify('last-child');
        }
    }
});


/**
 * This is a copy of the same function in utils.js, but also adjust horizontal scrolling
 * and perform few further checks on the current value to avoid changing the values when
 * it would be clamp to the current one in any case.
 * Return the amount of shift applied
 *
 * @param scrollView
 * @param actor
 */
function ensureActorVisibleInScrollView(scrollView, actor) {
    // access to scrollView.[hv]scroll was deprecated in gnome 46
    // instead, adjustment can be accessed directly
    // keep old way for backwards compatibility (gnome <= 45)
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
    let {y1} = box, {y2} = box, {x1} = box, {x2} = box;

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
