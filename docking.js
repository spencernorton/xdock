// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    GLib,
    Gio,
    GObject,
    Meta,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    AppMenu,
    AppDisplay,
    Dash,
    Main,
    OverviewControls,
    PopupMenu,
    SwitcherPopup,
    Workspace,
    WorkspacesView,
} from './dependencies/shell/ui.js';

import {
    AnimationUtils,
} from './dependencies/shell/misc.js';

import {Extension} from './dependencies/shell/extensions/extension.js';

import {
    AppIconIndicators,
    AppIcons,
    AppIconsDecorator,
    AppLauncher,
    AppSpread,
    DockDash,
    DesktopIconsIntegration,
    FileManager1API,
    Intellihide,
    LauncherAPI,
    Locations,
    Motion,
    NotificationsMonitor,
    Theming,
    Utils,
} from './imports.js';

import {animationsEnabled} from './animationSettings.js';
import {AppBadgeCounts} from './appBadgeCounts.js';
import {DockBlur} from './dockBlur.js';
import {
    KeyboardShortcuts,
    WorkspaceIsolation,
    WorkspaceScrollController,
} from './dockExtras.js';
import {DashSlideContainer} from './dockSlider.js';
import {DockRevealTriggers} from './dockTriggers.js';
import {
    DeferredTask,
    LifecycleState,
    RestorableValue,
    retryPendingRestorations,
    runCleanupTasks,
} from './lifecycle.js';
import {OverviewIntegration} from './overviewIntegration.js';
import {
    UnsupportedShellError,
    formatUnsupportedShellMessage,
    probeShellCapabilities,
    runShellCapabilityGate,
} from './shellApi.js';

const {signals: Signals} = imports;
const {gettext: __} = Extension;

const STARTUP_RESTORATION_RETRY_INTERVAL = 50;
const STARTUP_RESTORATION_RETRY_ATTEMPTS = 5;
const DOCK_CREATION_RETRY_DELAY = 1000;

export const State = Motion.DockMotionState;

// The names are those of the public interface, see docs/interface.md.
export const HideMode = Object.freeze({
    NEVER: 'never',
    OVERLAP: 'overlap',
    ALWAYS: 'always',
});

const Labels = Object.freeze({
    INITIALIZE: Symbol('initialize'),
    LOCATIONS: Symbol('locations'),
    SETTINGS: Symbol('settings'),
    STARTUP_ANIMATION: Symbol('startup-animation'),
});

const DEFAULT_SHELL_API = Object.freeze({
    AppDisplay,
    AppMenu,
    Dash,
    Main,
    OverviewControls,
    PopupMenu,
    SwitcherPopup,
    Workspace,
    WorkspacesView,
});

const XDock = GObject.registerClass({
    Properties: {
        'is-main': GObject.ParamSpec.boolean(
            'is-main', 'is-main', 'is-main',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT_ONLY,
            false),
        'monitor-index': GObject.ParamSpec.uint(
            'monitor-index', 'monitor-index', 'monitor-index',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT_ONLY,
            0, GLib.MAXUINT32, 0),
    },
    Signals: {
        'showing': {},
        'hiding': {},
    },
}, class XDock extends St.Bin {
    _init(params) {
        this._position = Utils.getPosition();

        // This is the centering actor
        super._init({
            ...params,
            name: 'xdockContainer',
            reactive: false,
            style_class: Theming.PositionStyleClass[this._position],
        });

        this._lifecycle = new LifecycleState(
            'dock',
            () => this._cleanup(),
            (error, operation) => logError(error, `Destroying ${operation}`));
        this.connect('destroy', () => this._lifecycle.destroy());

        try {
            this._lifecycle.enable(() => this._initializeDock());
        } catch (error) {
            // LifecycleState already released every owned external resource.
            // Destroy the partially initialized actor itself before propagating
            // the original construction failure to DockManager.
            this.destroy();
            throw error;
        }
    }

    _initializeDock() {
        // Seed every cleanup-owned slot before constructing an object that can
        // fail after publishing signals, sources, or compositor state.
        this._signalsHandler = null;
        this._intellihide = null;
        this._themeManager = null;
        this._blur = null;
        this._triggers = null;
        this._scrollController = null;
        this.dash = null;
        this._slider = null;
        this._motionController = null;
        this._box = null;

        // Load settings
        const {settings} = DockManager;
        this._isHorizontal = (this._position === St.Side.TOP) || (this._position === St.Side.BOTTOM);

        // Temporary ignore hover events linked to autohide for whatever reason
        this._ignoreHover = false;
        this._oldIgnoreHover = null;
        this._menuOpened = false;
        // Linked to settings regardless of autohide/intellihide temporary disable.
        this._autohideIsEnabled = null;
        this._intellihideIsEnabled = null;

        // Create intellihide object to monitor windows overlapping
        this._intellihide = new Intellihide.Intellihide(this.monitorIndex);

        // initialize dock state
        this._dockState = State.HIDDEN;

        // Put dock on the required monitor
        this._monitor = Main.layoutManager.monitors[this.monitorIndex];

        // Stores the dock's shown screen bounds for intellihide, edge leave
        // checks and the public interface.
        this._staticBox = new Clutter.ActorBox();
        this.hasStaticBox = false;
        this._triggers = new DockRevealTriggers(this);

        // Create a new dash object
        this.dash = new DockDash.DockDash(this.monitorIndex);

        if (Main.overview.isDummy || !settings.showShowAppsButton)
            this.dash.hideShowAppsButton();

        // Create the containers for sliding in and out and
        // centering, turn on track hover
        // This is the sliding actor whose allocation is to be tracked for input regions
        this._slider = new DashSlideContainer({
            monitor_index: this._monitor.index,
            side: this._position,
            slide_x: Main.layoutManager._startingUp ? 0 : 1,
            ...this._isHorizontal ? {
                x_align: Clutter.ActorAlign.CENTER,
            } : {
                y_align: Clutter.ActorAlign.CENTER,
            },
        });

        this._motionController = new Motion.DockMotionController({
            initialState: this._dockState,
            getProgress: () => this._slider.slideX,
            hasActiveTransition: () => this._slider.isSliding,
            startTransition: (plan, onComplete) => {
                this._slider.animateSlideTo(
                    plan.targetProgress,
                    plan.completeImmediately ? 0 : plan.fullDuration,
                    onComplete);
            },
            stopTransition: () => this._slider.stopSlide(),
            scheduleDelay: (delay, callback) => {
                const sourceId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, Math.round(delay), () => {
                        callback();
                        return GLib.SOURCE_REMOVE;
                    });
                try {
                    GLib.Source.set_name_by_id(sourceId,
                        '[xdock] delayed hide');
                } catch (error) {
                    GLib.source_remove(sourceId);
                    throw error;
                }
                return sourceId;
            },
            cancelDelay: sourceId => GLib.source_remove(sourceId),
            onStateChanged: state => {
                this._dockState = state;
                DockManager.getDefault()?.dockVisibilityChanged();
            },
            onTransitionStart: plan => this._startDockTransition(plan),
            onTransitionComplete: plan => this._completeDockTransition(plan),
        });

        // This is the actor whose hover status us tracked for autohide
        this._box = new St.BoxLayout({
            name: 'xdockBox',
            reactive: true,
            track_hover: true,
        });
        this._box.connect('notify::hover', this._hoverChanged.bind(this));

        // Connect global signals
        this._signalsHandler = new Utils.GlobalSignalsHandler(this);
        this._bindSettingsChanges();
        this._signalsHandler.add([
            // update when workarea changes, for instance if  other extensions modify the struts
            // (like moving th panel at the bottom)
            global.display,
            'workareas-changed',
            this._resetPosition.bind(this),
        ], [
            // A dock below the panel moves with it.
            Main.panel,
            'notify::height',
            this._updateStaticBox.bind(this),
        ], [
            global.display,
            'in-fullscreen-changed',
            this._updateBarrier.bind(this),
        ], [
            // Monitor windows overlapping
            this._intellihide,
            'status-changed',
            this._updateDashVisibility.bind(this),
        ], [
            this.dash,
            'menu-opened',
            () => {
                this._onMenuOpened();
            },
        ], [
            // sync hover after a popupmenu is closed
            this.dash,
            'menu-closed',
            () => {
                this._onMenuClosed();
            },
        ], [
            this.dash,
            'notify::requires-visibility',
            () => this._updateDashVisibility(),
        ]);

        if (!Main.overview.isDummy) {
            this._signalsHandler.add([
                Main.overview,
                'item-drag-begin',
                this._onDragStart.bind(this),
            ], [
                Main.overview,
                'item-drag-end',
                this._onDragEnd.bind(this),
            ], [
                Main.overview,
                'item-drag-cancelled',
                this._onDragEnd.bind(this),
            ], [
                Main.overview,
                'showing',
                this._onOverviewShowing.bind(this),
            ], [
                Main.overview,
                'hiding',
                this._onOverviewHiding.bind(this),
            ],
            [
                Main.overview,
                'hidden',
                this._onOverviewHidden.bind(this),
            ]);
        }

        this._themeManager = new Theming.ThemeManager(this);
        this._signalsHandler.add(this._themeManager, 'updated',
            () => this.dash.syncThemeStyles());
        this._blur = new DockBlur(this.dash, settings);

        this._signalsHandler.add(DockManager.iconTheme, 'changed', () => {
            AppIconIndicators.clearDominantColorCache();
            this.dash.refreshAppIcons();
        });

        // Since the actor is not a topLevel child and its parent is now not added to the Chrome,
        // the allocation change of the parent container (slide in and slideout) doesn't trigger
        // anymore an update of the input regions. Force the update manually, except during
        // transient magnification sweeps or active slide frames (finalized on slide completion).
        this.connect('notify::allocation', () => {
            if (this.dash?.isMagnifying || this._slider?.isSliding)
                return;
            Main.layoutManager._queueUpdateRegions();
        });


        // Since Clutter has no longer ClutterAllocationFlags,
        // "allocation-changed" signal has been removed. MR !1245
        this.dash._container.connect('notify::allocation', this._updateStaticBox.bind(this));
        this._slider.connect(this._isHorizontal ? 'notify::x' : 'notify::y',
            this._updateStaticBox.bind(this));

        // Load optional features that need to be activated for one dock only
        if (this.isMain)
            this._enableExtraFeatures();
        // Load optional features that need to be activated once per dock
        this._scrollController = new WorkspaceScrollController(this);
        this._scrollController.sync();

        // Add dash container actor and the container to the Chrome.
        this.set_child(this._slider);
        this._slider.set_child(this._box);
        this._box.add_child(this.dash);

        // Delay operations that require the shell to be fully loaded and with
        // user theme applied.
        if (Main.layoutManager._startingUp) {
            this._signalsHandler.addWithLabel(Labels.STARTUP_ANIMATION,
                Main.layoutManager, 'startup-complete', () => {
                    this._signalsHandler.removeWithLabel(Labels.STARTUP_ANIMATION);
                    this._finishCreation(() => {
                        this._trackDock();
                        this._initialize();
                    });
                });
        } else {
            // Show the dock only once fully initialized. This workarounds a
            // resize glitch we are seeing if the dock is initialized without
            // an animation.
            // $SOMETHING seems to resize it, but it's yet unclear what it is.
            this.opacity = 0;
            this._trackDock();
            this._signalsHandler.addWithLabel(Labels.INITIALIZE, global.stage,
                'after-paint', () => {
                    this._signalsHandler.removeWithLabel(Labels.INITIALIZE);
                    this._finishCreation(() => {
                        this._initialize();
                        this.opacity = 255;
                    });
                });
        }
    }

    _finishCreation(callback) {
        try {
            callback();
        } catch (error) {
            // This destroys the dock.
            DockManager.getDefault().dockCreationFailed(error);
        }
    }

    // A layout pass queued before a settings rebuild can still measure the
    // detached dock. St's default measurement needs a stage theme context.
    vfunc_get_preferred_height(forWidth) {
        if (!this._lifecycle || this._lifecycle.destroying || this._lifecycle.destroyed || !this.get_stage())
            return [0, 0];
        return super.vfunc_get_preferred_height(forWidth);
    }

    vfunc_get_preferred_width(forHeight) {
        if (!this._lifecycle || this._lifecycle.destroying || this._lifecycle.destroyed || !this.get_stage())
            return [0, 0];
        return super.vfunc_get_preferred_width(forHeight);
    }

    vfunc_allocate(box) {
        if (!this._lifecycle || this._lifecycle.destroying || this._lifecycle.destroyed || !this.get_stage())
            return;
        super.vfunc_allocate(box);
    }

    get released() {
        return this._lifecycle.destroyed;
    }

    get position() {
        return this._position;
    }

    get isHorizontal() {
        return this._isHorizontal;
    }

    get staticBox() {
        return this._staticBox;
    }

    // Monitors go before their docks do, and Mutter must not be asked about one
    // that is gone.
    get hasMonitor() {
        return this.monitorIndex < global.display.get_n_monitors();
    }

    // The Shell hides a dock that never hides under a full-screen window.
    get isShown() {
        return this.visible &&
            (this._dockState === State.SHOWN || this._dockState === State.SHOWING) &&
            !this._triggers.leaving;
    }

    /**
     * Bring in a hidden dock for somebody else. It leaves by its own rules.
     *
     * @returns {boolean} whether it was hidden
     */
    reveal() {
        if (this.isShown)
            return false;
        this._triggers.reveal();
        return true;
    }

    // Compatibility getters for edge-dwell Shell tests.
    get _dockDwellTimeoutId() {
        return this._triggers?.dwellTimeoutId ?? 0;
    }

    get _dockDwellSignalId() {
        return this._triggers?.dwellSignalId ?? 0;
    }

    /**
     * Versioned actor contract for Blur My Shell and similar visual
     * integrations. Consumers must reject versions they do not understand
     * instead of traversing this actor's private children.
     *
     * @returns {object} the stable v1 dock-surface actors
     */
    getBlurMyShellIntegration() {
        return {
            version: 1,
            dashBox: this._box,
            dash: this.dash,
            background: this.dash?._background ?? null,
        };
    }

    _untrackDock() {
        Main.layoutManager.untrackChrome(this);
    }

    _trackDock() {
        if (DockManager.settings.dockFixed) {
            if (this.get_parent())
                Main.layoutManager.removeChrome(this);
            Main.layoutManager.addChrome(this, {
                trackFullscreen: true,
                affectsStruts: true,
            });
        } else {
            if (this.get_parent())
                Main.layoutManager.removeChrome(this);
            Main.layoutManager.addChrome(this);
        }

        // Set the initial position.
        this._resetPosition();
    }

    _initialize() {
        // Create and apply height/width constraint to the dash.
        if (this._isHorizontal) {
            this.bind_property('width', this.dash, 'max-width',
                GObject.BindingFlags.SYNC_CREATE);
        } else {
            this.bind_property('height', this.dash, 'max-height',
                GObject.BindingFlags.SYNC_CREATE);
        }

        if (this._position === St.Side.RIGHT) {
            this.translation_x = -this.width;
            this.connect('notify::width', () =>
                (this.translation_x = -this.width));
        } else if (this._position === St.Side.BOTTOM) {
            this.translation_y = -this.height;
            this.connect('notify::height', () =>
                (this.translation_y = -this.height));
        }

        this._updateVisibilityMode();

        // In case we are already inside the overview when the extension is loaded,
        // for instance on unlocking the screen if it was locked with the overview open.
        if (Main.overview.visibleTarget)
            this._onOverviewShowing();

        this._updateAutoHideBarriers();
    }

    _cleanup() {
        const errors = runCleanupTasks([
            // Our destroy handler runs before LayoutManager's. Disposing the
            // children can synchronously update struts after Clutter has
            // detached the dock; stop tracking it before those notifications.
            ['chrome tracking', () => Main.layoutManager.untrackChrome(this)],
            // Cancel the delayed-hide source and active slide transition while
            // the slider and dependent actors are still alive. Retain the
            // controller if cancellation itself fails so the error remains
            // inspectable rather than silently discarding its ownership state.
            ['motion controller', () => {
                this._motionController?.cancel();
                this._motionController = null;
            }],
            // Disconnect cross-component callbacks before disposing any of
            // their GObject signal sources. GJS cannot disconnect a handler
            // from an already-disposed actor; doing so emitted critical
            // warnings from the Shell shutdown path during logout.
            ['dock signals', () => this._signalsHandler?.destroy()],
            // The blur is attached to the dash and must go before it.
            ['dock blur', () => this._blur?.destroy()],
            // These objects own global signals internally. Keep each teardown
            // independent because any one of them may be only partly built.
            ['dash', () => this.dash?.destroy()],
            ['intellihide', () => this._intellihide?.destroy()],
            ['theme manager', () => this._themeManager?.destroy()],
            ['workspace switcher popup', () => {
                const scroll = this._scrollController;
                this._scrollController = null;
                scroll?.destroy();
            }],
            // The slider and box are constructed before they are parented.
            // Destroy them explicitly so a fault anywhere in that interval
            // cannot leak native actors or their direct signal handlers.
            ['dock box actor', () => {
                const box = this._box;
                this._box = null;
                box?.destroy();
            }],
            ['dock slider actor', () => {
                const slider = this._slider;
                this._slider = null;
                slider?.destroy();
            }],
            ['reveal triggers', () => {
                const triggers = this._triggers;
                this._triggers = null;
                triggers?.destroy();
            }],
        ], (error, operation) => logError(error, `Destroying dock ${operation}`));

        delete this._staticBox;
        return errors;
    }

    _updateAutoHideBarriers() {
        this._triggers.updateAutoHideBarriers();
    }

    _updateBarrier() {
        this._triggers.updateBarrier();
    }

    _bindSettingsChanges() {
        const {settings} = DockManager;
        this._signalsHandler.add([
            settings,
            'changed::scroll-action',
            () => {
                this._scrollController?.sync();
            },
        ], [
            settings,
            'changed::dash-max-icon-size',
            () => {
                this.dash.setIconSize(settings.dashMaxIconSize);
            },
        ], [
            settings,
            'changed::icon-size-fixed',
            () => {
                this.dash.setIconSize(settings.dashMaxIconSize);
            },
        ], [
            settings,
            'changed::show-favorites',
            () => {
                this.dash._queueRedisplay();
            },
        ], [
            settings,
            'changed::show-trash',
            () => {
                this.dash._queueRedisplay();
            },
            Utils.SignalsHandlerFlags.CONNECT_AFTER,
        ], [
            settings,
            'changed::show-mounts',
            () => {
                this.dash._queueRedisplay();
            },
            Utils.SignalsHandlerFlags.CONNECT_AFTER,
        ], [
            settings,
            'changed::isolate-locations',
            () => this.dash.resetAppIcons(),
            Utils.SignalsHandlerFlags.CONNECT_AFTER,
        ], [
            settings,
            'changed::dance-urgent-applications',
            () => {
                for (const icon of this.dash.getAppIcons())
                    icon.notify('urgent');
            },
            Utils.SignalsHandlerFlags.CONNECT_AFTER,
        ], [
            settings,
            'changed::show-running',
            () => {
                this.dash._queueRedisplay();
            },
        ], [
            settings,
            'changed::show-apps-always-in-the-edge',
            () => {
                this.dash.updateShowAppsButton();
            },
        ], [
            settings,
            'changed::show-apps-at-top',
            () => {
                this.dash.updateShowAppsButton();
            },
        ], [
            settings,
            'changed::show-show-apps-button',
            () => {
                if (!Main.overview.isDummy &&
                        settings.showShowAppsButton)
                    this.dash.showShowAppsButton();
                else
                    this.dash.hideShowAppsButton();
            },
        ], [
            settings,
            'changed::dock-fixed',
            () => {
                this._untrackDock();
                // _trackDock() calls _resetPosition(), which updates visibility mode.
                this._trackDock();
                this._updateAutoHideBarriers();
                this._updateStaticBox();
            },
        ], [
            settings,
            'changed::manualhide',
            () => {
                this._updateVisibilityMode();
                this._updateAutoHideBarriers();
            },
        ], [
            settings,
            'changed::intellihide',
            () => {
                this._updateVisibilityMode();
                this._updateVisibleDesktop();
            },
        ], [
            settings,
            'changed::intellihide-mode',
            () => {
                this._intellihide.forceUpdate();
            },
        ], [
            settings,
            'changed::autohide',
            () => {
                this._updateVisibilityMode();
                this._updateAutoHideBarriers();
            },
        ], [
            settings,
            'changed::autohide-in-fullscreen',
            this._updateBarrier.bind(this),
        ], [
            settings,
            'changed::show-dock-urgent-notify',
            () => {
                this._updateDashVisibility();
            },
        ],
        [
            settings,
            'changed::extend-height',
            this._resetPosition.bind(this),
        ], [
            settings,
            'changed::height-fraction',
            this._resetPosition.bind(this),
        ], [
            settings,
            'changed::always-center-icons',
            () => {
                this.dash._queueRedisplay();
                this.dash.invalidateMagnifyGeometry();
            },
        ], [
            settings,
            'changed::require-pressure-to-show',
            () => this._updateAutoHideBarriers(),
        ], [
            settings,
            'changed::show-delay',
            () => {
                this._triggers.updatePressureBarrier();
                this._triggers.updateBarrier();
            },
        ], [
            settings,
            'changed::pressure-threshold',
            () => {
                this._triggers.updatePressureBarrier();
                this._triggers.updateBarrier();
            },
        ]);
    }

    // A window that covers the whole monitor can go to the screen without being
    // composited, and the dock over it would not be painted. Compositing is
    // forced for the entire Shell, so it is only asked for in that case: any
    // other visible dock would cost a game on another monitor its direct path.
    get inhibitsUnredirection() {
        return this.visible && this._dockState !== State.HIDDEN && this.hasMonitor &&
            (this._monitor.inFullscreen || this._hasWindowCoveringMonitor());
    }

    _hasWindowCoveringMonitor() {
        const {_monitor: monitor} = this;
        const covers = ({x, y, width, height}) =>
            x === monitor.x && y === monitor.y &&
            width === monitor.width && height === monitor.height;

        if (!covers(Main.layoutManager.getWorkAreaForMonitor(monitor.index)))
            return false;

        const workspace = global.workspace_manager.get_active_workspace();
        const topWindow = global.get_window_actors().findLast(actor => {
            const window = actor.get_meta_window();
            if (!window?.located_on_workspace(workspace) ||
                !window.showing_on_its_workspace() ||
                window.get_window_type() === Meta.WindowType.DESKTOP)
                return false;

            const {x, y, width, height} = window.get_buffer_rect();
            return width > 0 && height > 0 &&
                x < monitor.x + monitor.width && x + width > monitor.x &&
                y < monitor.y + monitor.height && y + height > monitor.y;
        })?.get_meta_window();
        return !!topWindow && covers(topWindow.get_buffer_rect());
    }

    /**
     * This is call when visibility settings change
     */
    _updateVisibilityMode() {
        const {settings} = DockManager;
        if (settings.dockFixed || settings.manualhide) {
            this._autohideIsEnabled = false;
            this._intellihideIsEnabled = false;
        } else {
            this._autohideIsEnabled = settings.autohide;
            this._intellihideIsEnabled = settings.hideMode === HideMode.OVERLAP;
        }

        if (this._autohideIsEnabled)
            this.add_style_class_name('autohide');
        else
            this.remove_style_class_name('autohide');

        if (this._intellihideIsEnabled && !Main.overview.visibleTarget)
            this._intellihide.enable();
        else
            this._intellihide.disable();

        this._updateDashVisibility();
    }

    /**
     * Show/hide dash based on, in order of priority:
     * overview visibility
     * fixed mode
     * intellihide
     * autohide
     * overview visibility
     */
    _updateDashVisibility() {
        if (DockManager.settings.manualhide) {
            this._ignoreHover = true;
            this._removeAnimations();
            this._animateOut(0, 0);
            return;
        }

        if (Main.overview.visibleTarget)
            return;

        // The menu belongs to an icon of the dock. Closing it asks again.
        if (this._menuOpened)
            return;

        const {settings} = DockManager;

        if (settings.dockFixed) {
            this._animateIn(settings.animationTime, 0);
        } else if (this._intellihideIsEnabled) {
            if (!this.dash.requiresVisibility && this._intellihide.getOverlapStatus()) {
                this._ignoreHover = false;
                // Do not hide if autohide is enabled and mouse is hover
                if (!this._box.hover || !this._autohideIsEnabled)
                    this._animateOut(settings.animationTime, 0);
            } else {
                this._ignoreHover = true;
                this._animateIn(settings.animationTime, 0);
            }
        } else {
            this._ignoreHover = false;

            if (this._box.hover || this.dash.requiresVisibility)
                this._animateIn(settings.animationTime, 0);
            else
                this._animateOut(settings.animationTime, 0);
        }
    }

    _onOverviewShowing() {
        this.add_style_class_name('overview');

        this._ignoreHover = true;
        this._intellihide.disable();
        this._animateIn(DockManager.settings.animationTime, 0);
    }

    _onOverviewHiding() {
        if (this._intellihideIsEnabled)
            this._intellihide.enable();
        this._updateDashVisibility();
    }

    _onOverviewHidden() {
        this.remove_style_class_name('overview');
        this._updateDashVisibility();
    }

    _onMenuOpened() {
        this._menuOpened = true;
        this._ignoreHover = true;
    }

    _onMenuClosed() {
        this._menuOpened = false;
        this._ignoreHover = false;
        this._box.sync_hover();
        this._updateDashVisibility();
    }

    _hoverChanged() {
        // A dock that goes from under the pointer loses its hover as well.
        if (!this._ignoreHover && this._motionController) {
            // Skip if dock is not in autohide mode for instance because it is shown
            // by intellihide.
            if (this._autohideIsEnabled) {
                if (this._box.hover || Main.overview.visible)
                    this._show();
                else
                    this._hide();
            }
        }
    }

    getDockState() {
        return this._dockState;
    }

    _show() {
        // Re-entering the dock cancels the grace-period hide without touching
        // a reveal that is already moving toward the shown position.
        this._motionController.cancelPendingHide();
        if ((this._dockState === State.HIDDEN) || (this._dockState === State.HIDING)) {
            this.emit('showing');
            this._animateIn(DockManager.settings.animationTime, 0);
        }
    }

    _hide() {
        // If no hiding animation is running or queued
        if (!this._motionController.hasPendingHide &&
            ((this._dockState === State.SHOWN) || (this._dockState === State.SHOWING))) {
            const {settings} = DockManager;
            const delay = settings.hideDelay;

            this.emit('hiding');
            this._animateOut(settings.animationTime, delay);
        }
    }

    _animateIn(time, delay) {
        this._animateTo(Motion.DockMotionTarget.SHOWN, time, delay);
    }

    _animateOut(time, delay) {
        this._animateTo(Motion.DockMotionTarget.HIDDEN, time, delay);
    }

    _animateTo(targetProgress, time, delay) {
        const delayMs = Number.isFinite(delay) ? Math.max(0, delay * 1000) : 0;
        const fullDuration = Number.isFinite(time) ? Math.max(0, time * 1000) : 0;
        // ease_property() applies Shell's policy to the base duration. The
        // standalone delay timer must apply that policy itself, including the
        // slow-down factor and the disabled-animations zero-delay behavior.
        // A dock that is still transparent takes its place at once. A slide would
        // go on after it turned opaque and flash a dock that belongs hidden.
        const animate = this.opacity > 0 && animationsEnabled() &&
            AnimationUtils.adjustAnimationTime(fullDuration) > 0;
        const adjustedDelay = AnimationUtils.adjustAnimationTime(delayMs);

        this._motionController.request({
            targetProgress,
            fullDuration,
            animationsEnabled: animate,
            delay: adjustedDelay,
        });
    }

    _startDockTransition(plan) {
        if (plan.targetProgress === Motion.DockMotionTarget.SHOWN)
            this.dash.iconAnimator.start();
        else
            this.dash.setMagnifyVisible(false);
    }

    _completeDockTransition(plan) {
        Main.layoutManager._queueUpdateRegions();

        if (plan.targetProgress === Motion.DockMotionTarget.SHOWN) {
            this.dash.setMagnifyVisible(true);
            // Remove barrier after a short grace delay so the pointer can cross
            // onto adjacent monitors once the dock is shown.
            this._triggers.scheduleBarrierRemoval();
            return;
        }

        this._triggers.cancelBarrierRemoval();
        this._triggers.updateBarrier();
        this.dash.iconAnimator.pause();
    }

    _resetPosition() {
        if (!this.hasMonitor)
            return;

        const [oldX, oldY] = this.get_position();
        const oldSize = this._isHorizontal ? this.width : this.height;
        const wasFixed = this.has_style_class_name('fixed');
        const wasExtended = this.has_style_class_name('extended');
        // Ensure variables linked to settings are updated.
        this._updateVisibilityMode();

        const {dockFixed: fixedIsEnabled, dockExtended: extendHeight} = DockManager.settings;

        if (fixedIsEnabled)
            this.add_style_class_name('fixed');
        else
            this.remove_style_class_name('fixed');

        // Note: do not use the workarea coordinates in the direction on which the dock is placed,
        // to avoid a loop [position change -> workArea change -> position change] with
        // fixed dock.
        const workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitorIndex);

        let fraction = DockManager.settings.heightFraction;
        if (extendHeight)
            fraction = 1;
        else if ((fraction < 0) || (fraction > 1))
            fraction = 0.95;

        if (this._isHorizontal) {
            this.width = Math.round(fraction * workArea.width);

            let posY = this._monitor.y;
            if (this._position === St.Side.BOTTOM)
                posY += this._monitor.height;

            this.x = workArea.x + Math.round((1 - fraction) / 2 * workArea.width);
            this.y = posY;

            if (extendHeight) {
                this.dash._container.set_width(this.width);
                this.add_style_class_name('extended');
            } else {
                this.dash._container.set_width(-1);
                this.remove_style_class_name('extended');
            }
        } else {
            this.height = Math.round(fraction * workArea.height);

            let posX = this._monitor.x;
            if (this._position === St.Side.RIGHT)
                posX += this._monitor.width;

            this.x = posX;
            this.y = workArea.y + Math.round((1 - fraction) / 2 * workArea.height);

            if (extendHeight) {
                this.dash._container.set_height(this.height);
                this.add_style_class_name('extended');
            } else {
                this.dash._container.set_height(-1);
                this.remove_style_class_name('extended');
            }
        }

        const size = this._isHorizontal ? this.width : this.height;
        if (this.x !== oldX || this.y !== oldY || size !== oldSize ||
            fixedIsEnabled !== wasFixed || extendHeight !== wasExtended)
            this.dash.invalidateMagnifyGeometry();
    }

    _updateVisibleDesktop() {
        if (!this._intellihideIsEnabled)
            return;

        const {desktopIconsUsableArea} = DockManager.getDefault();
        if (this._position === St.Side.BOTTOM)
            desktopIconsUsableArea.setMargins(this.monitorIndex, 0, this._box.height, 0, 0);
        else if (this._position === St.Side.TOP)
            desktopIconsUsableArea.setMargins(this.monitorIndex, this._box.height, 0, 0, 0);
        else if (this._position === St.Side.RIGHT)
            desktopIconsUsableArea.setMargins(this.monitorIndex, 0, 0, 0, this._box.width);
        else if (this._position === St.Side.LEFT)
            desktopIconsUsableArea.setMargins(this.monitorIndex, 0, 0, this._box.width, 0);
    }

    _updateStaticBox() {
        // The panel can change its height before the Shell has started up and
        // this dock is on the stage.
        if (!this.get_stage() || this.dash?._magnifyInfluence > 0 ||
            this.dash?._magnifyTimeline?.is_playing())
            return;

        this._staticBox.init_rect(
            this.x + this._slider.x - (this._position === St.Side.RIGHT ? this._box.width : 0),
            this.y + this._slider.y + this._slider.panelOffset -
                (this._position === St.Side.BOTTOM ? this._box.height : 0),
            this._box.width,
            this._box.height
        );
        this.hasStaticBox = true;
        DockManager.getDefault()?.emit('dock-changed');

        this._intellihide.updateTargetBox(this._staticBox);
        this._updateVisibleDesktop();
    }

    _removeAnimations() {
        this._motionController.cancel();
    }

    _onDragStart() {
        this._oldIgnoreHover = this._ignoreHover;
        this._ignoreHover = true;
        this._animateIn(DockManager.settings.animationTime, 0);
    }

    _onDragEnd() {
        if (this._oldIgnoreHover !== null)
            this._ignoreHover = this._oldIgnoreHover;
        this._oldIgnoreHover = null;
        this._box.sync_hover();
        this._updateDashVisibility();
    }

    /**
     * Show dock and give key focus to it
     */
    _onAccessibilityFocus(timestamp) {
        if (!Main.overview.visible)
            global.display.unset_input_focus(timestamp);
        this._box.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
        this._animateIn(DockManager.settings.animationTime, 0);
    }

    // Optional features to be enabled only for the main Dock
    _enableExtraFeatures() {
        // Restore dash accessibility
        Main.ctrlAltTabManager.addGroup(
            // Translators: the name of the dock where Ctrl+Alt+Tab lists it.
            this.dash, __('Dock'), 'user-bookmarks-symbolic',
            {focusCallback: timestamp => this._onAccessibilityFocus(timestamp)});
    }

    _activateApp(appIndex) {
        const children = this.dash._box.get_children().filter(actor => {
            return actor.child &&
                       actor.child.app;
        });

        // Apps currently in the dash
        const apps = children.map(actor => {
            return actor.child;
        });

        // Activate with button = 1, i.e. same as left click
        const button = 1;
        if (appIndex < apps.length)
            apps[appIndex].activate(button);
    }
});

export class DockManager {
    constructor(extension, {
        shellApi = DEFAULT_SHELL_API,
        capabilityProbe = probeShellCapabilities,
        onFailClosed = null,
    } = {}) {
        if (DockManager._singleton)
            throw new Error('XDock has been already initialized');

        // A previous teardown can retain a failed hasOverview restoration
        // independently of its destroyed manager. Repair that state before a
        // new manager is allowed to capture or temporarily change it again.
        const pendingRestorationErrors = retryPendingRestorations(error =>
            logError(error, 'Restoring detached startup overview state'));
        if (pendingRestorationErrors.length)
            throw pendingRestorationErrors[0].error;

        // This must run before the provisional singleton, settings handlers,
        // child constructors, stock Dash visibility, or overview injections.
        // Unsupported Shells therefore retain the untouched stock overview.
        runShellCapabilityGate(shellApi, () => {}, report => {
            throw new UnsupportedShellError(report);
        }, capabilityProbe);

        this._destroyed = false;
        this._destroying = false;
        this._capabilityFailureLogged = false;
        this._shellApi = shellApi;
        this._capabilityProbe = capabilityProbe;
        this._onFailClosed = onFailClosed;
        this._overviewIntegration = null;
        this._allDocks = [];
        this._unredirectInhibited = false;
        this._extension = extension;
        this._startupOverviewOverride = new RestorableValue(
            () => Main.sessionMode.hasOverview,
            value => (Main.sessionMode.hasOverview = value));
        // Replacing docks from BEFORE_REDRAW can invalidate actors already in
        // Clutter's layout snapshot. Own the replacement in a normal idle.
        this._toggleTask = new DeferredTask(
            callback => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                callback();
                return GLib.SOURCE_REMOVE;
            }),
            id => GLib.source_remove(id));
        // What fails while monitors or the session change often works a moment
        // later, when the Shell has finished with the change as well.
        this._retryTask = new DeferredTask(
            callback => GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                DOCK_CREATION_RETRY_DELAY, () => {
                    callback();
                    return GLib.SOURCE_REMOVE;
                }),
            id => GLib.source_remove(id));

        // Some child constructors use the static DockManager accessors. Publish
        // provisionally, then synchronously roll back on every initialization
        // failure so a failed enable cannot poison the rest of the Shell session.
        DockManager._singleton = this;

        try {
            this._initialize();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _initialize() {
        this._signalsHandler = new Utils.GlobalSignalsHandler(this);
        this._methodInjections = new Utils.InjectionsHandler(this);
        this._propertyInjections = new Utils.PropertyInjectionsHandler(this);
        this._settings = this._extension.getSettings(
            'org.gnome.shell.extensions.xdock');
        this._appSwitcherSettings = new Gio.Settings({schema_id: 'org.gnome.shell.app-switcher'});
        this._mapSettingsValues();

        this._iconTheme = new St.IconTheme();

        this._desktopIconsUsableArea =
            new DesktopIconsIntegration.DesktopIconsUsableAreaClass(this._extension);
        this._oldDash = Main.overview.isDummy ? null : Main.overview.dash;
        this._overviewIntegration = new OverviewIntegration(this);
        this._discreteGpuAvailable = AppDisplay.discreteGpuAvailable;
        this._appSpread = new AppSpread.AppSpread();
        this._notificationsMonitor = new NotificationsMonitor.NotificationsMonitor();
        this._badgeCounts = new AppBadgeCounts(this._settings, this._notificationsMonitor);
        this._appLauncher = new AppLauncher.AppGridLauncher(this._settings, this._badgeCounts);

        let overviewOpened = Main.overview.visible;
        const ensureRemoteModel = () => {
            const enabled = this._settings.showIconsEmblems;
            if (enabled && !this._remoteModel)
                this._remoteModel = new LauncherAPI.LauncherEntryRemoteModel();

            const decorate = enabled && !this._notificationsMonitor.dndMode && overviewOpened;
            if (decorate && !this._appIconsDecorator) {
                this._appIconsDecorator = new AppIconsDecorator.AppIconsDecorator();
            } else if (!decorate) {
                this._appIconsDecorator?.destroy();
                delete this._appIconsDecorator;
            }

            // Keep accepting the latest app count while Do Not Disturb hides
            // the badges. Most apps only publish when their count changes.
            this._badgeCounts.setRemoteModel(enabled ? this._remoteModel : null);
            if (!enabled) {
                this._remoteModel?.destroy();
                delete this._remoteModel;
            }
        };
        ensureRemoteModel();

        this._signalsHandler.add(Main.overview, 'showing', () => {
            if (!overviewOpened) {
                overviewOpened = true;
                ensureRemoteModel();
            }
        });

        this._signalsHandler.add(this._notificationsMonitor, 'state-changed',
            () => ensureRemoteModel());
        this._signalsHandler.add(this._settings, 'changed::show-icons-emblems',
            () => ensureRemoteModel());

        if (this._discreteGpuAvailable === undefined) {
            const updateDiscreteGpuAvailable = () => {
                const switcherooProxy = global.get_switcheroo_control();
                if (switcherooProxy) {
                    const prop = switcherooProxy.get_cached_property('HasDualGpu');
                    this._discreteGpuAvailable = prop?.unpack() ?? false;
                } else {
                    this._discreteGpuAvailable = false;
                }
            };
            this._signalsHandler.add(global, 'notify::switcheroo-control',
                () => updateDiscreteGpuAvailable());
            updateDiscreteGpuAvailable();
        }

        // Connect relevant signals to the toggling function
        this._bindSettingsChanges();

        // A window can start or stop covering a monitor when it gets another size
        // or goes to another monitor. A drag does not report every frame here.
        for (const [object, signal] of [
            [global.display, 'in-fullscreen-changed'],
            [global.display, 'workareas-changed'],
            [global.display, 'window-entered-monitor'],
            [global.window_manager, 'size-changed'],
        ])
            this._signalsHandler.add(object, signal, () => this._updateUnredirect());

        this._ensureLocations();

        this._tryCreateDocks();

        this._overrideAppMenus();

        // status variable: true when the overview is shown through the dash
        // applications button.
        this._forcedOverview = false;
    }

    static getDefault() {
        return DockManager._singleton;
    }

    static get allDocks() {
        return DockManager.getDefault()._allDocks;
    }

    static get extension() {
        return DockManager.getDefault().extension;
    }

    static get settings() {
        return DockManager.getDefault().settings;
    }

    get extension() {
        return this._extension;
    }

    get destroyed() {
        return this._destroyed;
    }

    get settings() {
        return this._settings;
    }

    static get iconTheme() {
        return DockManager.getDefault().iconTheme;
    }

    get iconTheme() {
        return this._iconTheme;
    }

    get fm1Client() {
        return this._fm1Client;
    }

    get remoteModel() {
        // Progress and quick lists stay under Do Not Disturb. What it hides are
        // counters and urgency, and their consumers see to that themselves.
        return this._remoteModel ?? null;
    }

    get badgeCounts() {
        return this._badgeCounts;
    }

    get docks() {
        return this._allDocks;
    }

    get mainDock() {
        return this._allDocks[0] ?? null;
    }

    get removables() {
        return this._removables;
    }

    get trash() {
        return this._trash;
    }

    get desktopIconsUsableArea() {
        return this._desktopIconsUsableArea;
    }

    get discreteGpuAvailable() {
        return AppDisplay.discreteGpuAvailable || this._discreteGpuAvailable;
    }

    get appSpread() {
        return this._appSpread;
    }

    get notificationsMonitor() {
        return this._notificationsMonitor;
    }

    _runCleanupTasks(tasks) {
        return runCleanupTasks(tasks,
            (error, operation) => logError(error, `XDock cleanup: ${operation}`));
    }

    getDockByMonitor(monitorIndex) {
        return this._allDocks.find(d => d.monitorIndex === monitorIndex);
    }

    _ensureLocations() {
        const {showMounts, showTrash} = this.settings;

        if (showTrash || showMounts) {
            if (!this._fm1Client)
                this._fm1Client = new FileManager1API.FileManager1Client();
        } else if (this._fm1Client) {
            this._fm1Client.destroy();
            this._fm1Client = null;
        }

        if (showMounts && !this._removables) {
            this._removables = new Locations.Removables();
        } else if (!showMounts && this._removables) {
            this._removables.destroy();
            this._removables = null;
        }

        if (showTrash && !this._trash) {
            this._trash = new Locations.Trash();
        } else if (!showTrash && this._trash) {
            this._trash.destroy();
            this._trash = null;
        }

        Locations.unWrapFileManagerApp();
        [this._methodInjections, this._propertyInjections].forEach(
            injections => injections.removeWithLabel(Labels.LOCATIONS));

        if (showMounts || showTrash) {
            if (this.settings.isolateLocations) {
                const fileManagerApp = Locations.wrapFileManagerApp();

                this._methodInjections.addWithLabel(Labels.LOCATIONS, [
                    Shell.AppSystem.prototype, 'get_running',
                    function (originalMethod, ...args) {
                        /* eslint-disable no-invalid-this */
                        const runningApps = originalMethod.call(this, ...args);
                        const locationApps = Locations.getRunningApps();
                        if (!locationApps.length)
                            return runningApps;

                        const fileManagerIdx = runningApps.indexOf(fileManagerApp);
                        if (fileManagerIdx > -1 && fileManagerApp?.state !== Shell.AppState.RUNNING)
                            runningApps.splice(fileManagerIdx, 1);

                        return [...runningApps, ...locationApps].sort(Utils.shellAppCompare);
                        /* eslint-enable no-invalid-this */
                    },
                ],
                [
                    Shell.WindowTracker.prototype, 'get_window_app',
                    function (originalMethod, window) {
                        /* eslint-disable no-invalid-this */
                        const locationApp = Locations.getRunningApps().find(a =>
                            a.get_windows().includes(window));
                        return locationApp ?? originalMethod.call(this, window);
                        /* eslint-enable no-invalid-this */
                    },
                ],
                [
                    Shell.WindowTracker.prototype, 'get_app_from_pid',
                    function (originalMethod, pid) {
                        /* eslint-disable no-invalid-this */
                        const locationApp = Locations.getRunningApps().find(a =>
                            a.get_pids().includes(pid));
                        return locationApp ?? originalMethod.call(this, pid);
                        /* eslint-enable no-invalid-this */
                    },
                ]);

                const {get: defaultFocusAppGetter} = Object.getOwnPropertyDescriptor(
                    Shell.WindowTracker.prototype, 'focus_app');
                this._propertyInjections.addWithLabel(Labels.LOCATIONS,
                    Shell.WindowTracker.prototype, 'focus_app', {
                        get() {
                            const locationApp = Locations.getRunningApps().find(a => a.isFocused);
                            return locationApp ?? defaultFocusAppGetter.call(this);
                        },
                    });
            }
        }
    }

    _toggle() {
        if (this._destroying || this._destroyed)
            return;

        // This rebuild has a retry of its own.
        this._retryTask.cancel();
        this._toggleTask.schedule(() => this._rebuildDocks());
    }

    _rebuildDocks(retry = true) {
        if (this._destroying || this._destroyed)
            return;

        // The old docks can have failed since this rebuild was asked for.
        this._retryTask.cancel();

        const supported = runShellCapabilityGate(this._shellApi,
            () => true,
            report => {
                this._failClosedForUnsupportedShell(report);
                return false;
            }, this._capabilityProbe);
        if (!supported)
            return;

        // Whatever could not be released is logged by now. It is no reason to
        // leave the user without a dock.
        this._restoreDash(true);
        if (this._destroying || this._destroyed)
            return;

        this._deleteDocks();
        if (this._destroying || this._destroyed)
            return;

        try {
            if (!this._tryCreateDocks(retry))
                return;
        } catch (error) {
            if (!(error instanceof UnsupportedShellError))
                throw error;

            // The mutation-boundary probe can observe a session-mode
            // replacement that raced the first probe above. At this point
            // the previous custom docks are already gone and stock Dash is
            // restored, so tear down the remaining manager state as well.
            this._failClosedForUnsupportedShell(error.report);
            return;
        }
        if (this._destroying || this._destroyed)
            return;

        this.emit('toggled');
    }

    /**
     * Create all docks or none. After a failure the stock dash is usable, and
     * the docks are tried once more; after that they wait for the next change
     * that rebuilds them.
     *
     * @param {boolean} retry whether to try again after a failure
     * @returns {boolean} whether the docks are there
     */
    _tryCreateDocks(retry = true) {
        this._retryCreation = retry;
        try {
            this._createDocks();
            return true;
        } catch (error) {
            if (error instanceof UnsupportedShellError)
                throw error;

            this.dockCreationFailed(error);
            return false;
        }
    }

    /**
     * Also for a dock that fails later, while it finishes its set-up.
     *
     * @param {Error} error what went wrong
     */
    dockCreationFailed(error) {
        this._restoreDash(true);
        // Restoring the dash drops the handler that does this after the start.
        if (!Main.layoutManager._startingUp) {
            this._runCleanupTasks([
                ['startup overview state', () => this._restoreStartupOverview()],
            ]);
        }
        this._deleteDocks();
        if (this._destroying || this._destroyed)
            return;

        if (this._retryCreation) {
            logError(error, 'XDock could not create its docks and will try again');
            this._retryTask.schedule(() => this._rebuildDocks(false));
        } else {
            logError(error, 'XDock could not create its docks, ' +
                'the stock dash stays until the monitors, the session or a setting change');
        }
    }

    _mapExternalSetting(settings, key, mappedKey, mapValueFunction) {
        const camelMappedKey = mappedKey.replace(/-([a-z\d])/g, k => k[1].toUpperCase());

        const dockPropertyDesc = Object.getOwnPropertyDescriptor(this.settings, camelMappedKey);

        if (!dockPropertyDesc)
            throw new Error('Setting %s not found in dock'.format(mappedKey));

        const mappedValue = () => mapValueFunction(settings.get_value(key).recursiveUnpack());
        Object.defineProperty(this.settings, camelMappedKey, {
            get: () => mappedValue() ?? dockPropertyDesc.value,
            // Kept while the external setting decides, for when it no longer does.
            set: value => {
                dockPropertyDesc.value = value;
            },
        });

        this._signalsHandler.addWithLabel(Labels.SETTINGS, settings,
            'changed::%s'.format(key), () => {
                try {
                    this._signalsHandler.blockWithLabel(Labels.SETTINGS);
                    this.settings.emit('changed::%s'.format(mappedKey), mappedKey);
                } finally {
                    this._signalsHandler.unblockWithLabel(Labels.SETTINGS);
                }
            });
    }

    _mapSettingsValues() {
        this.settings.settingsSchema.list_keys().forEach(key => {
            const camelKey = key.replace(/-([a-z\d])/g, k => k[1].toUpperCase());
            const updateSetting = () => {
                const schemaKey = this.settings.settingsSchema.get_key(key);
                if (schemaKey.get_range().deepUnpack()[0] === 'enum')
                    this.settings[camelKey] = this.settings.get_enum(key);
                else
                    this.settings[camelKey] = this.settings.get_value(key).recursiveUnpack();
            };
            updateSetting();
            this._signalsHandler.addWithLabel(Labels.SETTINGS, this.settings,
                `changed::${key}`, updateSetting);
            if (key !== camelKey) {
                Object.defineProperty(this.settings, key,
                    {get: () => this.settings[camelKey]});
            }
        });
        // The three hiding keys are one choice, and this is the only place that
        // reads them together. With all three off nothing would bring the dock
        // back, so that is a dock that never hides, like dock-fixed. Theming,
        // previews and the overview ask for `dockFixed`, so it answers for both.
        const readHideMode = () => {
            if (this.settings.get_boolean('dock-fixed'))
                return HideMode.NEVER;
            if (this.settings.get_boolean('intellihide'))
                return HideMode.OVERLAP;
            return this.settings.get_boolean('autohide') ? HideMode.ALWAYS : HideMode.NEVER;
        };
        let hideMode = readHideMode();
        Object.defineProperties(this.settings, {
            hideMode: {get: () => hideMode},
            dockFixed: {get: () => hideMode === HideMode.NEVER, set: () => {}},
        });
        ['dock-fixed', 'intellihide', 'autohide'].forEach(key =>
            this._signalsHandler.addWithLabel(Labels.SETTINGS, this.settings,
                `changed::${key}`, () => {
                    const {dockFixed} = this.settings;
                    hideMode = readHideMode();
                    if (key !== 'dock-fixed' && this.settings.dockFixed !== dockFixed)
                        this.settings.emit('changed::dock-fixed', 'dock-fixed');
                    this.emit('dock-changed');
                }));

        Object.defineProperties(this.settings, {
            dockExtended: {get: () => this.settings.extendHeight},
        });
    }

    _bindSettingsChanges() {
        // Connect relevant signals to the toggling function
        this._signalsHandler.addWithLabel(Labels.SETTINGS, [
            Utils.getMonitorManager(),
            'monitors-changed',
            this._toggle.bind(this),
        ], [
            Main.sessionMode,
            'updated',
            this._toggle.bind(this),
        ], [
            this._settings,
            'changed::multi-monitor',
            this._toggle.bind(this),
        ], [
            this._settings,
            'changed::preferred-monitor',
            this._toggle.bind(this),
        ], [
            this._settings,
            'changed::preferred-monitor-by-connector',
            this._toggle.bind(this),
        ], [
            this._settings,
            'changed::dock-position',
            this._toggle.bind(this),
        ], [
            this._settings,
            'changed::show-trash',
            () => this._ensureLocations(),
        ], [
            this._settings,
            'changed::show-mounts',
            () => this._ensureLocations(),
        ], [
            this._settings,
            'changed::isolate-locations',
            () => this._ensureLocations(),
        ], ...['changed::dock-fixed', 'changed::intellihide'].map(signal => [
            this._settings,
            signal,
            () => {
                if (this._settings.hideMode !== HideMode.OVERLAP)
                    this._desktopIconsUsableArea.resetMargins();
            },
        ]), [
            this._settings,
            'changed::show-apps-action',
            () => {
                this._allDocks.forEach(dock => this._syncShowAppsButtonMode(dock));
                if (this._settings.showAppsAction !== 1 /* launcher */)
                    this._appLauncher.close();
                else
                    this._prewarmLauncher();
            },
        ]);

        this._mapExternalSetting(this._appSwitcherSettings, 'current-workspace-only',
            'isolate-workspaces', value => value || undefined);
    }

    _createDocks() {
        // Keep this guard at the mutation boundary as well as in the
        // constructor. Session-mode changes can replace overview internals
        // while the extension remains loaded.
        runShellCapabilityGate(this._shellApi, () => {}, report => {
            throw new UnsupportedShellError(report);
        }, this._capabilityProbe);

        // If there are no monitors (headless configurations, but it can also
        // happen temporary while disconnecting and reconnecting monitors), just
        // do nothing. When a monitor will be connected we we'll be notified and
        // and thus create the docks. This prevents pointing trying to access
        // monitors throughout the code, were we are assuming that at least the
        // primary monitor is present.
        if (Main.layoutManager.monitors.length <= 0)
            return;

        // Session-mode transitions can create a real overview after this
        // manager started against a dummy one. Capture that newly-created stock
        // Dash before constructing or publishing its replacement.
        if (!Main.overview.isDummy) {
            // The overview answers with the dash it uses now. When another dock
            // put its own there, treating that one as the stock dash would
            // squeeze the other dock to nothing.
            this._oldDash = this.overviewControls.get_children().find(
                child => child instanceof Dash.Dash) ?? Main.overview.dash;
        }

        this._preferredMonitorIndex = this.settings.preferredMonitor;
        if (this._preferredMonitorIndex === -2) {
            const monitorManager = Utils.getMonitorManager();
            this._preferredMonitorIndex = monitorManager.get_monitor_for_connector(
                this.settings.preferredMonitorByConnector);
        } else if (this._preferredMonitorIndex >= 0) {
            // Primary monitor used to be always 0 in Gdk, but the shell has a different
            // concept (where the order depends on mutter order).
            // So even if now the extension settings may use the same logic of the shell
            // we prefer not to break the previously configured systems, and so we still
            // assume that the gsettings monitor numbering follows the old strategy.
            // This ensure the indexing in the settings and in the shell are matched,
            // i.e. that we start counting from the primaryMonitorIndex
            this._preferredMonitorIndex =
                (Main.layoutManager.primaryIndex + this._preferredMonitorIndex) %
                Main.layoutManager.monitors.length;
        }

        // In case of multi-monitor, we consider the dock on the primary monitor
        // to be the preferred (main) one regardless of the settings the dock
        // goes on the primary monitor also if the settings are inconsistent
        // (e.g. desired monitor not connected).
        if (this.settings.multiMonitor ||
            this._preferredMonitorIndex < 0 ||
            this._preferredMonitorIndex > Main.layoutManager.monitors.length - 1)
            this._preferredMonitorIndex = Main.layoutManager.primaryIndex;


        // First we create the main Dock, to get the extra features to bind to this one
        this._createDock({
            monitorIndex: this._preferredMonitorIndex,
            isMain: true,
        });

        // Make the necessary changes to Main.overview.dash
        this._prepareMainDash();

        if (this.settings.multiMonitor) {
            const nMon = Main.layoutManager.monitors.length;
            for (let iMon = 0; iMon < nMon; iMon++) {
                if (iMon === this._preferredMonitorIndex)
                    continue;

                this._createDock({monitorIndex: iMon});
            }
        }

        // Load optional features. We load *after* the docks are created, since
        // we need to connect the signals to all dock instances.
        this._workspaceIsolation = new WorkspaceIsolation();
        this._workspaceIsolation.enable();
        this._keyboardShortcuts = new KeyboardShortcuts();
        this._keyboardShortcuts.enable();
        this._prewarmLauncher();

        this.emit('docks-ready');
    }

    _failClosedForUnsupportedShell(report) {
        if (this._capabilityFailureLogged)
            return this.destroy();

        this._capabilityFailureLogged = true;
        const message = formatUnsupportedShellMessage(report);
        const onFailClosed = this._onFailClosed;
        this._onFailClosed = null;
        try {
            onFailClosed?.(this);
        } catch (error) {
            logError(error, 'Releasing failed XDock manager export');
        }
        const errors = this.destroy();
        log(message);
        return errors;
    }

    _createDock(params) {
        const dock = new XDock(params);
        this._allDocks.push(dock);

        // connect app icon into the view selector
        dock.dash.showAppsButton.connectObject(
            'notify::checked', button => this._onShowAppsButtonToggled(button),
            'clicked', button => this._onShowAppsButtonClicked(button),
            dock);
        this._syncShowAppsButtonMode(dock);

        dock.connect('notify::visible', () => this.dockVisibilityChanged());
        const overlapId = dock._intellihide.connect('status-changed',
            () => this._updateUnredirect());

        const id = dock.connect('destroy', () => {
            dock.disconnect(id);
            dock._intellihide.disconnect(overlapId);
            const index = this._allDocks.indexOf(dock);
            if (index !== -1)
                this._allDocks.splice(index, 1);
        });
        this.dockVisibilityChanged();

        return dock;
    }

    dockVisibilityChanged() {
        this._updateUnredirect();
        this.emit('dock-changed');
    }

    // The compositor counts these requests. One owner with one reference
    // cannot leave them unbalanced, however the docks come and go.
    _updateUnredirect() {
        const inhibit = this._allDocks.some(dock => dock.inhibitsUnredirection);
        if (inhibit === this._unredirectInhibited)
            return;

        this._unredirectInhibited = inhibit;
        if (inhibit)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }

    _prepareMainDash() {
        this._overviewIntegration.prepareMainDash(this._oldDash);
    }

    _restoreStartupOverview() {
        return this._startupOverviewOverride?.restore();
    }

    _deleteDocks() {
        const workspaceIsolation = this._workspaceIsolation;
        const keyboardShortcuts = this._keyboardShortcuts;
        const docks = [...this._allDocks ?? []];
        this._workspaceIsolation = null;
        this._keyboardShortcuts = null;

        const errors = this._runCleanupTasks([
            ['workspace isolation', () => workspaceIsolation?.destroy()],
            ['keyboard shortcuts', () => keyboardShortcuts?.destroy()],
            ['desktop icon margins', () => this._desktopIconsUsableArea?.resetMargins()],
            ...docks.flatMap((dock, index) => [
                [`dock ${index + 1}`, () => dock.destroy()],
                // Whatever went wrong, it must not stay on the screen.
                [`dock ${index + 1} actor`, () => {
                    if (!dock.released)
                        Clutter.Actor.prototype.destroy.call(dock);
                }],
            ]),
            ['docks-destroyed signal', () => this.emit('docks-destroyed')],
        ]);

        this._allDocks = [];
        this._updateUnredirect();
        return errors;
    }

    _restoreDash(bestEffort = false) {
        return this._overviewIntegration?.restoreDash(bestEffort) ?? [];
    }

    get overviewControls() {
        return Main.overview._overview.controls;
    }

    get searchController() {
        return this.overviewControls._searchController;
    }

    // With the launcher chosen, the Applications button stops being a toggle:
    // a click opens the launcher and nothing else. `checked` then stays the
    // overview's, which sets it whenever the app grid shows, so Super+A and
    // the overview's own ways into the app grid work as in the Shell. The
    // launcher used to follow `checked` instead, and so opened on top of the
    // app grid every time Super+A showed it.
    _syncShowAppsButtonMode(dock) {
        const launcher = this.settings.showAppsAction === 1;
        dock.dash.showAppsButton.toggle_mode = !launcher;
    }

    _prewarmLauncher() {
        if (this.settings.showAppsAction === 1 /* launcher */)
            this._appLauncher?.schedulePrewarm(() => this.mainDock?.dash.showAppsButton);
    }

    _onShowAppsButtonClicked(button) {
        if (this.settings.showAppsAction !== 1 /* launcher */)
            return;

        if (Main.overview.visible)
            Main.overview.hide();
        this._appLauncher.toggle(button);
    }

    _onShowAppsButtonToggled(button) {
        const {checked} = button;
        const {overviewControls} = this;

        if (!Main.overview.visible) {
            this.mainDock.dash.showAppsButton._fromDesktop = true;
            Main.overview.show(OverviewControls.ControlsState.APP_GRID);
        } else if (!checked && this.mainDock.dash.showAppsButton._fromDesktop &&
            !this._inCtrlAltTabSwitcher) {
            Main.overview.hide();
            this.mainDock.dash.showAppsButton._fromDesktop = false;
        } else {
            // TODO: I'm not sure how reliable this is, we might need to move the
            // _onShowAppsButtonToggled logic into the extension.
            if (!checked)
                this.mainDock.dash.showAppsButton._fromDesktop = false;


            // Instead of "syncing" the stock button, let's call its callback directly.
            overviewControls._onShowAppsButtonToggled();
        }

        // Because we "disconnected" from the search controller, we have to manage its state.
        this.searchController._setSearchActive(false);
    }

    _overrideAppMenus() {
        this._overviewIntegration.overrideAppMenus();
    }

    destroy() {
        if (this._destroyed || this._destroying)
            return [];

        this._destroying = true;
        const startupOverviewOverride = this._startupOverviewOverride;
        const errors = [];
        try {
            errors.push(...this._runCleanupTasks([
                ['pending dock recreation', () => this._toggleTask?.deactivate()],
                ['pending dock creation retry', () => this._retryTask?.deactivate()],
                ['startup overview state', () => this._restoreStartupOverview()],
                ['destroy signal', () => this.emit('destroy')],
                ['overview integration', () => this._overviewIntegration?.destroy()],
                ['dock deletion', () => this._deleteDocks()],
                ['recently clicked app state', () => AppIcons.resetRecentlyClickedApp()],
                ['dominant color cache', () => AppIconIndicators.clearDominantColorCache()],
                ['file manager client', () => this._fm1Client?.destroy()],
                ['application spread', () => this._appSpread?.destroy()],
                ['application launcher', () => this._appLauncher?.destroy()],
                ['application icon decorator', () => this._appIconsDecorator?.destroy()],
                ['application badge counts', () => this._badgeCounts?.destroy()],
                ['notifications monitor', () => this._notificationsMonitor?.destroy()],
                ['trash integration', () => this._trash?.destroy()],
                ['file manager wrapping', () => Locations.unWrapFileManagerApp()],
                ['removable integration', () => this._removables?.destroy()],
                ['launcher remote model', () => this._remoteModel?.destroy()],
                ['desktop icons integration', () => this._desktopIconsUsableArea?.destroy()],
                ['global signal handler', () => this._signalsHandler?.destroy()],
                ['method injection handler', () => this._methodInjections?.destroy()],
                ['property injection handler', () => this._propertyInjections?.destroy()],
            ]));
            return errors;
        } finally {
            // Cleanup callbacks can synchronously queue work, and cancellation
            // itself can fail. Deactivation blocks both cases; retry cancellation
            // and startup restoration after every callback has finished.
            errors.push(...this._runCleanupTasks([
                ['pending dock recreation final cancellation', () =>
                    this._toggleTask?.cancel()],
                ['pending dock creation retry final cancellation', () =>
                    this._retryTask?.cancel()],
                ['startup overview state final restoration', () =>
                    this._restoreStartupOverview()],
                ['startup overview state deferred restoration', () => {
                    if (!startupOverviewOverride?.active)
                        return;

                    // This callback owns only the RestorableValue and global
                    // Shell state. It never dereferences the manager after the
                    // manager's teardown has released its children.
                    startupOverviewOverride.restoreEventually(callback =>
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                            STARTUP_RESTORATION_RETRY_INTERVAL, () => {
                                callback();
                                return GLib.SOURCE_REMOVE;
                            }), {
                        attempts: STARTUP_RESTORATION_RETRY_ATTEMPTS,
                        onError: (error, attempt) => logError(error,
                            `Restoring startup overview state (deferred attempt ${attempt})`),
                    });
                }],
            ]));
            this._workspaceIsolation = null;
            this._keyboardShortcuts = null;
            this._allDocks = [];
            this._fm1Client = null;
            this._notificationsMonitor = null;
            this._badgeCounts = null;
            this._appSpread = null;
            this._appLauncher = null;
            this._trash = null;
            this._removables = null;
            this._iconTheme = null;
            this._remoteModel = null;
            this._appIconsDecorator = null;
            this._settings = null;
            this._appSwitcherSettings = null;
            this._startupOverviewOverride = null;
            this._shellApi = null;
            this._capabilityProbe = null;
            this._onFailClosed = null;
            this._oldDash = null;
            this._desktopIconsUsableArea = null;
            this._signalsHandler = null;
            this._methodInjections = null;
            this._overviewIntegration = null;
            this._propertyInjections = null;
            this._extension = null;
            this._destroying = false;
            this._destroyed = true;

            if (DockManager._singleton === this)
                DockManager._singleton = null;
        }
    }
}
Signals.addSignalMethods(DockManager.prototype);
