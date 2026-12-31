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
    AppDisplay,
    Dash,
    Main,
    OverviewControls,
} from './dependencies/shell/ui.js';

import {
    AnimationUtils,
} from './dependencies/shell/misc.js';

import {Extension} from './dependencies/shell/extensions/extension.js';
import {resetAppVolume} from './appVolume.js';

import {
    AppIcons,
    AppLauncher,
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
import {BackgroundApps} from './backgroundApps.js';
import {DockBlur} from './dockBlur.js';
import {
    KeyboardShortcuts,
    WorkspaceIsolation,
} from './dockExtras.js';
import {DashSlideContainer} from './dockSlider.js';
import {DockRevealTriggers} from './dockTriggers.js';
import {DeferredTask, runCleanupTasks, startFeature} from './lifecycle.js';
import {OverviewIntegration} from './overviewIntegration.js';

const {signals: Signals} = imports;
const {gettext: __} = Extension;

const DOCK_CREATION_RETRY_DELAY = 1000;

export const State = Motion.DockMotionState;

// The names are those of the public interface, see docs/interface.md.
export const HideMode = Object.freeze({
    NEVER: 'never',
    OVERLAP: 'overlap',
    ALWAYS: 'always',
});

const Labels = Object.freeze({
    ADJUST: Symbol('adjust'),
    INITIALIZE: Symbol('initialize'),
    LOCATIONS: Symbol('locations'),
    SETTINGS: Symbol('settings'),
    STARTUP_ANIMATION: Symbol('startup-animation'),
});

const XDock = GObject.registerClass({
    Properties: {
        'is-main': GObject.ParamSpec.boolean(
            'is-main', 'is-main', 'is-main',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT,
            false),
        'monitor-index': GObject.ParamSpec.uint(
            'monitor-index', 'monitor-index', 'monitor-index',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT,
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

        // Whether everything it owned is given back.
        this.released = false;
        this.connect('destroy', () => this._cleanup());

        try {
            this._initializeDock();
        } catch (error) {
            // Whatever is there already must not stay behind.
            this.destroy();
            throw error;
        }
    }

    _initializeDock() {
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
        this.connector = null;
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
        this._blur = startFeature('the blur behind the dock',
            () => new DockBlur(this.dash, settings));

        this._signalsHandler.add(DockManager.iconTheme, 'changed',
            () => this.dash.refreshAppIcons());

        this.dash._container.connect('notify::allocation', this._updateStaticBox.bind(this));
        this._slider.connect(this._isHorizontal ? 'notify::x' : 'notify::y',
            this._updateStaticBox.bind(this));

        // Load optional features that need to be activated for one dock only
        if (this.isMain)
            this._enableExtraFeatures();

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
        if (this.released !== false || !this.get_stage())
            return [0, 0];
        return super.vfunc_get_preferred_height(forWidth);
    }

    vfunc_get_preferred_width(forHeight) {
        if (this.released !== false || !this.get_stage())
            return [0, 0];
        return super.vfunc_get_preferred_width(forHeight);
    }

    vfunc_allocate(box) {
        if (this.released === false && this.get_stage())
            super.vfunc_allocate(box);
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

        // Moving the actor alone does not make the Shell measure its struts.
        Main.layoutManager._queueUpdateRegions();

        this._updateVisibilityMode();

        // In case we are already inside the overview when the extension is loaded,
        // for instance on unlocking the screen if it was locked with the overview open.
        if (Main.overview.visibleTarget)
            this._onOverviewShowing();

        this._updateAutoHideBarriers();
    }

    _cleanup() {
        if (this.released)
            return;
        this.released = true;
        runCleanupTasks([
            // Our destroy handler runs before LayoutManager's. Disposing the
            // children can synchronously update struts after Clutter has
            // detached the dock; stop tracking it before those notifications.
            ['chrome tracking', () => Main.layoutManager.untrackChrome(this)],
            // Cancel the delayed-hide source and active slide transition while
            // the slider and dependent actors are still alive.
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
        ], [
            settings,
            'changed::height-fraction',
            this._resetPosition.bind(this),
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
        if (settings.dockFixed) {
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
        // Ensure variables linked to settings are updated.
        this._updateVisibilityMode();

        const {dockFixed: fixedIsEnabled} = DockManager.settings;

        if (fixedIsEnabled)
            this.add_style_class_name('fixed');
        else
            this.remove_style_class_name('fixed');

        // Note: do not use the workarea coordinates in the direction on which the dock is placed,
        // to avoid a loop [position change -> workArea change -> position change] with
        // fixed dock.
        const workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitorIndex);

        let fraction = DockManager.settings.heightFraction;
        if ((fraction < 0) || (fraction > 1))
            fraction = 0.95;

        if (this._isHorizontal) {
            this.width = Math.round(fraction * workArea.width);

            let posY = this._monitor.y;
            if (this._position === St.Side.BOTTOM)
                posY += this._monitor.height;

            this.x = workArea.x + Math.round((1 - fraction) / 2 * workArea.width);
            this.y = posY;
        } else {
            this.height = Math.round(fraction * workArea.height);

            let posX = this._monitor.x;
            if (this._position === St.Side.RIGHT)
                posX += this._monitor.width;

            this.x = posX;
            this.y = workArea.y + Math.round((1 - fraction) / 2 * workArea.height);
        }

        const size = this._isHorizontal ? this.width : this.height;
        if (this.x !== oldX || this.y !== oldY || size !== oldSize ||
            fixedIsEnabled !== wasFixed)
            this.dash.invalidateMagnifyGeometry();
    }

    /**
     * Take a place: another monitor, or the same one with another number, size
     * or scale. The Shell has new monitor objects after every change.
     *
     * @param {number} monitorIndex the monitor's index now
     * @param {boolean} isMain whether this is the main dock now
     */
    adjust(monitorIndex, isMain) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        const moved = ['x', 'y', 'width', 'height', 'geometry_scale'].some(key =>
            monitor[key] !== this._monitor[key]);

        this.monitorIndex = monitorIndex;
        this._monitor = monitor;
        this._slider.monitorIndex = monitorIndex;
        this._intellihide.monitorIndex = monitorIndex;

        const icons = this.dash.getAppIcons();
        this.dash._monitorIndex = monitorIndex;
        for (const icon of icons) {
            icon.monitorIndex = monitorIndex;
            icon._syncMonitorIsolation();
            icon._previewMenu?.fitMonitor();
            icon._previewMenuStyle = null;
        }
        if (moved) {
            for (const icon of [...icons, this.dash._showAppsIcon]) {
                icon._menu?.close();
                icon._previewMenu?.close();
            }
            // The place is measured only while no icon is magnified.
            this.dash._resetMagnify();
        }
        // Windows shrink towards their icon, which has its place after a layout.
        this._signalsHandler.removeWithLabel(Labels.ADJUST);
        this._signalsHandler.addWithLabel(Labels.ADJUST, global.stage, 'after-paint', () => {
            this._signalsHandler.removeWithLabel(Labels.ADJUST);
            this.dash.getAppIcons().forEach(icon => icon._updateWindows());
        });
        global.stage.queue_redraw();

        if (isMain !== this.isMain) {
            this.isMain = isMain;
            if (isMain) {
                this._enableExtraFeatures();
            } else {
                startFeature('its place in Ctrl+Alt+Tab',
                    () => Main.ctrlAltTabManager.removeGroup(this.dash));
            }
        }

        // The slider leaves room for the panel, which only one monitor has. What
        // follows needs the new place at once, and a dock that a full-screen
        // window hid gets one only when it shows.
        this._slider.queue_relayout();
        this._resetPosition();
        this.show();
        this.get_allocation_box();
        this._updateStaticBox();
        this._updateVisibleDesktop();
        this._updateAutoHideBarriers();
        this._intellihide.forceUpdate();
        this._blur?.sync();
        this.dash._queueRedisplay();
        // The Shell decides by the place whether a window covers the dock, and
        // measures the struts only when asked to.
        Main.layoutManager._updateVisibility();
        Main.layoutManager._queueUpdateRegions();
    }

    _updateVisibleDesktop() {
        if (!this._intellihideIsEnabled)
            return;

        const {desktopIconsUsableArea} = DockManager.getDefault();
        if (!desktopIconsUsableArea)
            return;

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
        if (!this.get_stage() || this.dash?._store.influence.value > 0)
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
        // Restore dash accessibility. GNOME 51 moves the focus with a key
        // controller on the group, and only a reactive actor gets keys.
        if (Clutter.KeyController)
            this.dash.reactive = true;
        startFeature('its place in Ctrl+Alt+Tab', () => Main.ctrlAltTabManager.addGroup(
            // Translators: the name of the dock where Ctrl+Alt+Tab lists it.
            this.dash, __('Dock'), 'user-bookmarks-symbolic',
            {focusCallback: timestamp => this._onAccessibilityFocus(timestamp)}));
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
    constructor(extension) {
        if (DockManager._singleton)
            throw new Error('XDock has been already initialized');

        this._destroyed = false;
        this._allDocks = [];
        this._unredirectInhibited = false;
        this._extension = extension;
        // The Shell's own value, while the overview is left out at the start.
        this._hasOverview = null;
        // Whether adjusting the docks is not enough.
        this._rebuildNeeded = false;
        // Whether the launcher could not start the last time.
        this._launcherFailed = false;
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

        this._desktopIconsUsableArea = startFeature('margins for desktop icons',
            () => new DesktopIconsIntegration.DesktopIconsUsableAreaClass(this._extension));
        this._overviewIntegration = new OverviewIntegration(this);
        this._discreteGpuAvailable = AppDisplay.discreteGpuAvailable;
        this.backgroundApps = this._startPart('marks for background apps', new BackgroundApps());
        this._notificationsMonitor = this._startPart('counting notifications',
            new NotificationsMonitor.NotificationsMonitor());
        this._badgeCounts = new AppBadgeCounts(this._settings, this._notificationsMonitor);
        this._appLauncher = startFeature('its launcher',
            () => new AppLauncher.AppGridLauncher(this._settings, this._badgeCounts));

        const ensureRemoteModel = () => {
            const enabled = this._settings.showIconsEmblems;
            if (enabled && !this._remoteModel) {
                this._remoteModel = this._startPart('counters and progress that apps send',
                    new LauncherAPI.LauncherEntryRemoteModel());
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

        this._signalsHandler.add(this._settings, 'changed::show-icons-emblems',
            ensureRemoteModel);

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
            startFeature('the choice of a graphics card', updateDiscreteGpuAvailable);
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

        startFeature('its words in the menus of apps',
            () => this._overviewIntegration.overrideAppMenus());
    }

    // The icons use such a part all the time. When it cannot start they keep an
    // empty one, which reports nothing.
    _startPart(name, part) {
        startFeature(name, () => part.start(), () => part.destroy());
        return part;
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
        const {showMounts, showTrash, isolateLocations} = this.settings;
        startFeature('trash and disks', () => this._showLocations(showTrash, showMounts),
            () => this._showLocations(false, false));

        const unhook = () => {
            Locations.unWrapFileManagerApp();
            [this._methodInjections, this._propertyInjections].forEach(
                injections => injections.removeWithLabel(Labels.LOCATIONS));
        };
        unhook();
        if (isolateLocations && (this._trash || this._removables))
            startFeature('windows for trash and disks', () => this._hookLocations(), unhook);
    }

    _showLocations(showTrash, showMounts) {
        if (showTrash || showMounts) {
            this._fm1Client ??= new FileManager1API.FileManager1Client();
        } else {
            this._fm1Client?.destroy();
            this._fm1Client = null;
        }

        if (showMounts) {
            this._removables ??= new Locations.Removables();
        } else {
            this._removables?.destroy();
            this._removables = null;
        }

        if (showTrash) {
            this._trash ??= new Locations.Trash();
            // Now, and not while the dash collects its icons.
            this._trash.getApp();
        } else {
            this._trash?.destroy();
            this._trash = null;
        }
    }

    // A window that shows the trash or a disk belongs to that icon.
    _hookLocations() {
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

    _toggle() {
        this._rebuildNeeded = true;
        this._queueAdjust();
    }

    _queueAdjust() {
        if (!this._destroyed)
            this._toggleTask.schedule(() => this._adjustDocks());
    }

    /**
     * Fit the docks to the monitors there are now. The dock of a monitor that
     * is still there stays the same one.
     */
    _adjustDocks() {
        const places = this._monitorsForDocks();
        // While monitors are plugged Mutter can have none for a moment. Another
        // change follows when they are back.
        if (!places.length)
            return;

        if (this._rebuildNeeded || !this._allDocks.length || this._findStockDash() !== this._oldDash) {
            this._rebuildDocks();
            return;
        }

        try {
            this._placeDocks(places);
        } catch (error) {
            logError(error, 'XDock could not adjust its docks and builds them anew');
            this._rebuildDocks();
        }
    }

    _placeDocks(places) {
        // A monitor can get another number, so ask by its connector.
        const docks = new Map();
        const spare = [];
        for (const dock of this._allDocks) {
            const index = dock.connector
                ? Utils.getMonitorManager().get_monitor_for_connector(dock.connector) : -1;
            if (places.includes(index) && !docks.has(index))
                docks.set(index, dock);
            else
                spare.push(dock);
        }
        // The only dock goes along with the main monitor, and a monitor can
        // come back with another connector.
        for (const index of places) {
            if (!docks.has(index) && spare.length)
                docks.set(index, spare.shift());
        }

        // It belongs to a dock, or to a screen edge, that may not be there now.
        this._appLauncher?.close({animate: false});
        const newMain = docks.get(places[0]) !== this.mainDock;
        if (newMain)
            this._overviewIntegration.restoreDash();
        this._desktopIconsUsableArea?.resetMargins();
        if (spare.length) {
            // These can wait to take the numbers off a dock.
            this._keyboardShortcuts.destroy();
            spare.forEach(dock => dock.destroy());
            this._startKeyboardShortcuts();
        }

        places.forEach((index, i) => {
            if (docks.has(index))
                docks.get(index).adjust(index, i === 0);
            else
                docks.set(index, this._createDock({monitorIndex: index, isMain: i === 0}));
        });
        this._allDocks = places.map(index => docks.get(index));
        this._rememberConnectors();
        if (newMain) {
            this._prepareMainDash();
            this._prewarmLauncher();
        }
        this.dockVisibilityChanged();
    }

    _rememberConnectors() {
        startFeature('the names of the monitors', () => {
            for (const monitor of Utils.getMonitorManager().get_logical_monitors()) {
                const dock = this.getDockByMonitor(monitor.get_number());
                if (dock)
                    dock.connector = monitor.get_monitors()[0].get_connector();
            }
        });
    }

    _startKeyboardShortcuts() {
        this._keyboardShortcuts = new KeyboardShortcuts();
        startFeature('keyboard shortcuts', () => this._keyboardShortcuts.enable(),
            () => this._keyboardShortcuts.destroy());
    }

    _rebuildDocks(retry = true) {
        this._rebuildNeeded = false;
        // The old docks can have failed since this rebuild was asked for.
        this._retryTask.cancel();

        // Whatever could not be released is logged by now. It is no reason to
        // leave the user without a dock.
        this._overviewIntegration.restoreDash();
        this._deleteDocks();
        if (!this._destroyed && this._tryCreateDocks(retry))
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
        this._overviewIntegration.restoreDash();
        // Restoring the dash drops the handler that does this after the start.
        if (!Main.layoutManager._startingUp)
            this.restoreStartupOverview();
        this._deleteDocks();
        if (this._destroyed)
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
    }

    _bindSettingsChanges() {
        // Connect relevant signals to the toggling function
        this._signalsHandler.addWithLabel(Labels.SETTINGS, [
            Utils.getMonitorManager(),
            'monitors-changed',
            this._queueAdjust.bind(this),
        ], [
            Main.sessionMode,
            'updated',
            () => {
                // A session without an overview can be followed by one with it.
                if (!this._allDocks.length || this._findStockDash() !== this._oldDash)
                    this._queueAdjust();
            },
        ], [
            this._settings,
            'changed::multi-monitor',
            this._queueAdjust.bind(this),
        ], [
            this._settings,
            'changed::preferred-monitor',
            this._queueAdjust.bind(this),
        ], [
            this._settings,
            'changed::preferred-monitor-by-connector',
            this._queueAdjust.bind(this),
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
                    this._desktopIconsUsableArea?.resetMargins();
            },
        ]), [
            this._settings,
            'changed::show-apps-action',
            () => {
                this._allDocks.forEach(dock => this._syncShowAppsButtonMode(dock));
                if (this._settings.showAppsAction !== 1 /* launcher */)
                    this._appLauncher?.close();
                else
                    this._prewarmLauncher();
            },
        ]);

        this._mapExternalSetting(this._appSwitcherSettings, 'current-workspace-only',
            'isolate-workspaces', value => value || undefined);
    }

    /**
     * @returns {Dash.Dash} the overview's own dash, or null without an overview
     */
    _findStockDash() {
        if (Main.overview.isDummy)
            return null;

        // The overview answers with the dash it uses now. When another dock
        // put its own there, treating that one as the stock dash would
        // squeeze the other dock to nothing.
        return startFeature('the dash of the overview', () =>
            this.overviewControls.get_children().find(
                child => child instanceof Dash.Dash) ?? Main.overview.dash);
    }

    /**
     * @returns {number[]} the monitors that get a dock, the main dock's first
     */
    _monitorsForDocks() {
        const {monitors, primaryIndex} = Main.layoutManager;
        // There are none in headless configurations, and for a moment while
        // monitors are disconnected and connected again.
        if (!monitors.length)
            return [];

        let preferred = this.settings.preferredMonitor;
        if (preferred === -2) {
            preferred = Utils.getMonitorManager().get_monitor_for_connector(
                this.settings.preferredMonitorByConnector);
        } else if (preferred >= 0) {
            // The setting counts from the primary monitor on, as Gdk once did,
            // the Shell in Mutter's order.
            preferred = (primaryIndex + preferred) % monitors.length;
        }

        // With a dock on every monitor the main one is on the primary monitor,
        // and so is the only one when the monitor asked for is not connected.
        if (this.settings.multiMonitor || preferred < 0 || preferred > monitors.length - 1)
            preferred = primaryIndex;

        const others = monitors.map((_monitor, index) => index).filter(index => index !== preferred);
        return this.settings.multiMonitor ? [preferred, ...others] : [preferred];
    }

    _createDocks() {
        const places = this._monitorsForDocks();
        if (!places.length)
            return;

        // The session can have got a real overview since the last time. Find its
        // dash before building the one in its place.
        this._oldDash = this._findStockDash();

        // First we create the main Dock, to get the extra features to bind to this one
        this._createDock({monitorIndex: places[0], isMain: true});

        // Make the necessary changes to Main.overview.dash
        this._prepareMainDash();

        for (const monitorIndex of places.slice(1))
            this._createDock({monitorIndex});
        this._rememberConnectors();

        // Load optional features. We load *after* the docks are created, since
        // we need to connect the signals to all dock instances.
        this._workspaceIsolation = new WorkspaceIsolation();
        this._workspaceIsolation.enable();
        this._startKeyboardShortcuts();
        this._prewarmLauncher();

        this.emit('docks-ready');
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
        const overview = this._overviewIntegration;
        startFeature('its place in the overview',
            () => overview.prepareMainDash(this._oldDash), () => {
                overview.restoreDash();
                // Nothing else would give it back while the Shell starts.
                this.restoreStartupOverview();
            });
        startFeature('its start animation',
            () => overview.prepareStartup(), () => overview.skipStartup());
    }

    // The Shell opens the overview at the start only if the session has one.
    skipStartupOverview() {
        this._hasOverview ??= Main.sessionMode.hasOverview;
        Main.sessionMode.hasOverview = false;
    }

    restoreStartupOverview() {
        if (this._hasOverview !== null)
            Main.sessionMode.hasOverview = this._hasOverview;
        this._hasOverview = null;
    }

    _deleteDocks() {
        const workspaceIsolation = this._workspaceIsolation;
        const keyboardShortcuts = this._keyboardShortcuts;
        const docks = [...this._allDocks];
        this._workspaceIsolation = null;
        this._keyboardShortcuts = null;

        this._runCleanupTasks([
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
    }

    get overviewControls() {
        return Main.overview._overview.controls;
    }

    get appLauncher() {
        return this._appLauncher;
    }

    get searchController() {
        return this.overviewControls._searchController;
    }

    get _usesLauncher() {
        return this.settings.showAppsAction === 1 && this._appLauncher !== null;
    }

    // With the launcher chosen, the Applications button stops being a toggle:
    // a click opens the launcher and nothing else. `checked` then stays the
    // overview's, which sets it whenever the app grid shows, so Super+A and
    // the overview's own ways into the app grid work as in the Shell. The
    // launcher used to follow `checked` instead, and so opened on top of the
    // app grid every time Super+A showed it.
    _syncShowAppsButtonMode(dock) {
        dock.dash.showAppsButton.toggle_mode = !this._usesLauncher;
    }

    // It is built only when it is needed. One failure can be chance, and the
    // overview takes over that time. After two in a row it does so for good.
    _tryLauncher(start) {
        let works = true;
        startFeature('its launcher', start, () => {
            works = false;
            if (!this._launcherFailed)
                return;
            const launcher = this._appLauncher;
            this._appLauncher = null;
            this._allDocks.forEach(dock => this._syncShowAppsButtonMode(dock));
            launcher?.destroy();
        });
        this._launcherFailed = !works;
        return works;
    }

    _prewarmLauncher() {
        if (this._usesLauncher) {
            this._appLauncher.schedulePrewarm(() => this.mainDock?.dash.showAppsButton,
                start => this._tryLauncher(start));
        }
    }

    _onShowAppsButtonClicked(button) {
        if (this._usesLauncher)
            this._openLauncher(() => this._appLauncher.toggle(button));
    }

    toggleLauncher(dock) {
        if (this._appLauncher?.isOpen)
            this._appLauncher.close();
        else
            this._openLauncher(() => this._appLauncher.open(this._getLauncherAnchor(dock)));
    }

    _openLauncher(open) {
        if (Main.overview.visible)
            Main.overview.hide();
        if (!this._appLauncher || !this._tryLauncher(open))
            Main.overview.show(OverviewControls.ControlsState.APP_GRID);
    }

    // The Applications button can be switched off, and a full-screen window
    // hides the whole dock. The key then opens the launcher from the middle of
    // the dock, or of the screen edge where the dock would be.
    _getLauncherAnchor({dash, monitorIndex}) {
        const anchor = [dash.showAppsButton, dash].find(actor => actor.mapped);
        if (anchor)
            return anchor;

        const {layoutManager} = Main;
        const {x, y, width, height} = layoutManager.monitors[monitorIndex];
        const [alongX, alongY] = {
            [St.Side.TOP]: [0.5, 0],
            [St.Side.RIGHT]: [1, 0.5],
            [St.Side.BOTTOM]: [0.5, 1],
            [St.Side.LEFT]: [0, 0.5],
        }[Utils.getPosition()];
        layoutManager.setDummyCursorGeometry(
            x + Math.round(width * alongX), y + Math.round(height * alongY), 0, 0);
        return layoutManager.dummyCursor;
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

    destroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;
        try {
            this._runCleanupTasks([
                ['pending dock recreation', () => this._toggleTask.deactivate()],
                ['pending dock creation retry', () => this._retryTask.deactivate()],
                ['startup overview state', () => this.restoreStartupOverview()],
                ['destroy signal', () => this.emit('destroy')],
                ['overview integration', () => this._overviewIntegration?.destroy()],
                ['dock deletion', () => this._deleteDocks()],
                ['recently clicked app state', () => AppIcons.resetRecentlyClickedApp()],
                ['app volume state', () => resetAppVolume()],
                ['file manager client', () => this._fm1Client?.destroy()],
                ['background apps', () => this.backgroundApps?.destroy()],
                ['application launcher', () => this._appLauncher?.destroy()],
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
            ]);
        } finally {
            // Whoever still holds this object must not hold all of the dock.
            for (const key of ['_settings', '_appSwitcherSettings', '_iconTheme', '_oldDash',
                '_overviewIntegration', '_notificationsMonitor', '_badgeCounts', '_appLauncher',
                '_remoteModel', '_fm1Client', '_trash', '_removables', '_desktopIconsUsableArea',
                '_signalsHandler', '_methodInjections', '_propertyInjections', '_extension'])
                this[key] = null;
            DockManager._singleton = null;
        }
    }
}
Signals.addSignalMethods(DockManager.prototype);
