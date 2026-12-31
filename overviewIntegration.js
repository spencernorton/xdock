// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    St,
} from './dependencies/gi.js';

import {
    AppMenu,
    Main,
    OverviewControls,
    SwitcherPopup,
    Workspace,
    WorkspacesView,
} from './dependencies/shell/ui.js';

import {Extension} from './dependencies/shell/extensions/extension.js';
import {Docking, Utils} from './imports.js';
import {runCleanupTasks} from './lifecycle.js';
import {OverviewMotion} from './overviewMotion.js';

const {gettext: __} = Extension;

const STARTUP_ANIMATION_TIME = 500;

const Labels = Object.freeze({
    MAIN_DASH: Symbol('main-dash'),
    OLD_DASH_CHANGES: Symbol('old-dash-changes'),
    STARTUP_ANIMATION: Symbol('startup-animation'),
});

/**
 * Temporarily override a single own property on `object` for the duration of
 * `callback` without allocating a PropertyInjectionsHandler on every frame.
 *
 * @param {object} object target object
 * @param {string} name property name
 * @param {PropertyDescriptor} descriptor temporary descriptor
 * @param {Function} callback synchronous body
 * @returns {*} callback return value
 */
function withTemporaryProperty(object, name, descriptor, callback) {
    const hadOwn = Object.prototype.hasOwnProperty.call(object, name);
    const previous = hadOwn ? Object.getOwnPropertyDescriptor(object, name) : null;
    Object.defineProperty(object, name, {configurable: true, ...descriptor});
    try {
        return callback();
    } finally {
        if (hadOwn && previous)
            Object.defineProperty(object, name, previous);
        else
            delete object[name];
    }
}

/**
 * Owns GNOME Shell Overview, stock Dash, startup animation, and AppMenu
 * integration for DockManager.
 */
export class OverviewIntegration {
    constructor(manager) {
        this._manager = manager;
        this._prepared = false;
        this._oldDash = null;
        this._signalsHandler = new Utils.GlobalSignalsHandler();
        this._methodInjections = new Utils.InjectionsHandler();
        this._vfuncInjections = new Utils.VFuncInjectionsHandler();
        this._propertyInjections = new Utils.PropertyInjectionsHandler();
        this._motion = new OverviewMotion();
        this._motion.inject(this._methodInjections);
    }

    get _overviewControls() {
        return Main.overview._overview.controls;
    }

    get _searchController() {
        return this._overviewControls._searchController;
    }

    _prepareStartupAnimation() {
        Docking.DockManager.allDocks.forEach(dock => {
            const {dash} = dock;

            dock.opacity = 255;
            dash.set({
                opacity: 0,
                translation_x: 0,
                translation_y: 0,
            });
        });
    }

    _runStartupAnimation() {
        Docking.DockManager.allDocks.forEach(dock => {
            const {dash} = dock;

            switch (dock.position) {
            case St.Side.LEFT:
                dash.translation_x = -dash.width;
                break;
            case St.Side.RIGHT:
                dash.translation_x = dash.width;
                break;
            case St.Side.BOTTOM:
                dash.translation_y = dash.height;
                break;
            case St.Side.TOP:
                dash.translation_y = -dash.height;
                break;
            }

            dash.ease({
                opacity: 255,
                translation_x: 0,
                translation_y: 0,
                duration: STARTUP_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
    }

    prepareMainDash(oldDash) {
        // Mark prepared before the first mutation so constructor rollback can
        // repair even a partially prepared overview.
        this._prepared = true;
        this._oldDash = oldDash;

        const manager = this._manager;

        this._propertyInjections.removeWithLabel(Labels.MAIN_DASH);
        // Other docks take this one for the Shell's own dash, hide it and squeeze
        // it to one pixel. So they get the real one, never XDock's.
        this._propertyInjections.addWithLabel(Labels.MAIN_DASH, Main.overview, 'dash', {
            get: () => Main.overview.isDummy ? manager.mainDock.dash : oldDash,
        });

        if (Main.overview.isDummy)
            return;

        // Hide stock Dash and pin height to 1px so app-grid spring animations
        // still trigger allocation when no workspace thumbnails are visible.
        oldDash.hide();
        oldDash.set_height(1);

        this._signalsHandler.addWithLabel(Labels.OLD_DASH_CHANGES, [
            oldDash,
            'notify::visible',
            () => oldDash.hide(),
        ], [
            oldDash,
            'notify::height',
            () => oldDash.set_height(1),
        ]);

        // The app grid takes the size of a dragged icon from here.
        this._propertyInjections.addWithLabel(Labels.MAIN_DASH, oldDash, 'iconSize', {
            get: () => manager.mainDock.dash.iconSize,
            set: () => {},
        });

        // Pretend to be the dash so app grid swarm animation originates from
        // XDock's Applications button.
        this._overviewControls.dash = manager.mainDock.dash;
        this._searchController._showAppsButton = manager.mainDock.dash.showAppsButton;

        this._methodInjections.addWithLabel(Labels.MAIN_DASH, oldDash,
            'setMaxSize', () => {});
        this._methodInjections.addWithLabel(Labels.MAIN_DASH, oldDash,
            'allocate', () => {});
        this._methodInjections.addWithLabel(Labels.MAIN_DASH, oldDash,
            'get_preferred_height', (_originalMethod, ...args) => {
                if (manager.mainDock.get_stage() && manager.mainDock.isHorizontal &&
                    !manager.settings.dockFixed)
                    return manager.mainDock.get_preferred_height(...args);
                return [0, 0];
            });

        const ControlsManagerLayout = this._overviewControls.layout_manager.constructor;

        const maybeAdjustBoxSize = (state, box, spacing) => {
            spacing = spacing ?? 0;

            if (state === OverviewControls.ControlsState.WINDOW_PICKER) {
                const searchBox = this._overviewControls._searchEntry.get_allocation_box();
                const {shouldShow: wsThumbnails} = this._overviewControls._thumbnailsBox;

                if (!wsThumbnails) {
                    box.y1 += spacing;
                    box.y2 -= spacing;
                }

                box.y2 -= searchBox.get_height() + 2 * spacing;
            }

            return box;
        };

        const maybeAdjustBoxToDock = (state, box, spacing) => {
            maybeAdjustBoxSize(state, box, spacing);

            if (!manager.mainDock.get_stage() || manager.mainDock.isHorizontal ||
                manager.settings.dockFixed)
                return box;

            const [, preferredWidth] = manager.mainDock.get_preferred_width(
                box.get_height());

            if (manager.mainDock.position === St.Side.LEFT)
                box.x1 += preferredWidth;
            else if (manager.mainDock.position === St.Side.RIGHT)
                box.x2 -= preferredWidth;

            return box;
        };

        this._vfuncInjections.addWithLabel(Labels.MAIN_DASH, ControlsManagerLayout.prototype,
            'allocate', function (container) {
                /* eslint-disable no-invalid-this */
                const oldPostAllocation = this._runPostAllocation;
                this._runPostAllocation = () => {};
                try {
                    const monitor = Main.layoutManager.findMonitorForActor(container);
                    const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
                    const startX = workArea.x - monitor.x;
                    const startY = workArea.y - monitor.y;
                    const workAreaBox = new Clutter.ActorBox();
                    workAreaBox.set_origin(startX, startY);
                    workAreaBox.set_size(workArea.width, workArea.height);

                    const spacing = this._spacing ?? this.spacing ?? 0;

                    maybeAdjustBoxToDock(undefined, workAreaBox, spacing);
                    const oldStartY = workAreaBox.y1;

                    withTemporaryProperty(Main.layoutManager.panelBox, 'height', {value: startY}, () => {
                        if (Main.layoutManager.panelBox.y === Main.layoutManager.primaryMonitor.y)
                            workAreaBox.y1 -= oldStartY;

                        this.vfunc_allocate(container, workAreaBox);
                    });
                    workAreaBox.y1 = oldStartY;

                    const adjustActorHorizontalAllocation = actor => {
                        if (!actor.visible || !workAreaBox.x1)
                            return;

                        const contentBox = actor.get_allocation_box();
                        contentBox.set_size(workAreaBox.get_width(), contentBox.get_height());
                        contentBox.set_origin(workAreaBox.x1, contentBox.y1);
                        actor.allocate(contentBox);
                    };

                    [this._searchEntry, this._workspacesThumbnails,
                        this._searchController].forEach(
                        actor => adjustActorHorizontalAllocation(actor));
                } finally {
                    this._runPostAllocation = oldPostAllocation;
                }
                this._runPostAllocation();
                /* eslint-enable no-invalid-this */
            });

        function workspaceBoxOriginFixer(originalFunction, state, workAreaBox, ...args) {
            /* eslint-disable no-invalid-this */
            const workspaceBox = originalFunction.call(this, state, workAreaBox, ...args);
            workspaceBox.set_origin(workAreaBox.x1, workspaceBox.y1);
            return workspaceBox;
            /* eslint-enable no-invalid-this */
        }

        this._methodInjections.addWithLabel(Labels.MAIN_DASH, [
            ControlsManagerLayout.prototype,
            '_computeWorkspacesBoxForState',
            function (originalFunction, state, ...args) {
                /* eslint-disable no-invalid-this */
                if (state === OverviewControls.ControlsState.HIDDEN)
                    return originalFunction.call(this, state, ...args);

                const box = workspaceBoxOriginFixer.call(this, originalFunction, state, ...args);
                const spacing = this._spacing ?? this.spacing ?? 0;
                const dock = Docking.DockManager.getDefault().getDockByMonitor(
                    Main.layoutManager.primaryIndex);
                if (!dock)
                    return box;
                return maybeAdjustBoxSize(state, box, spacing);
                /* eslint-enable no-invalid-this */
            },
        ], [
            WorkspacesView.SecondaryMonitorDisplay.prototype,
            '_getWorkspacesBoxForState',
            function (originalFunction, state, ...args) {
                /* eslint-disable no-invalid-this */
                if (state === OverviewControls.ControlsState.HIDDEN)
                    return originalFunction.call(this, state, ...args);

                const box = workspaceBoxOriginFixer.call(this, originalFunction, state, ...args);
                const dock = Docking.DockManager.getDefault().getDockByMonitor(this._monitorIndex);
                if (!dock)
                    return box;
                if (state === OverviewControls.ControlsState.WINDOW_PICKER &&
                    dock.position === St.Side.BOTTOM) {
                    const [, preferredHeight] = dock.get_preferred_height(box.get_width());
                    box.y2 -= preferredHeight;
                }
                return box;
                /* eslint-enable no-invalid-this */
            },
        ], [
            ControlsManagerLayout.prototype,
            '_getAppDisplayBoxForState',
            function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                return workspaceBoxOriginFixer.call(this, originalFunction, ...args);
                /* eslint-enable no-invalid-this */
            },
        ], [
            SwitcherPopup.SwitcherPopup.prototype,
            '_finish',
            function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                if (this.constructor.name === 'CtrlAltTabPopup') {
                    const dockManager = Docking.DockManager.getDefault();
                    if (!dockManager || dockManager._inCtrlAltTabSwitcher)
                        return;

                    dockManager._inCtrlAltTabSwitcher = true;
                    try {
                        this.constructor.prototype._finish.call(this, ...args);
                    } finally {
                        delete dockManager._inCtrlAltTabSwitcher;
                    }
                }
                originalFunction.call(this, ...args);
                /* eslint-enable no-invalid-this */
            },
        ]);

        this._vfuncInjections.addWithLabel(Labels.MAIN_DASH, Workspace.WorkspaceBackground.prototype,
            'allocate', function (box) {
                /* eslint-disable no-invalid-this */
                this.vfunc_allocate(box);

                const monitor = Main.layoutManager.monitors[this._monitorIndex];
                const [contentWidth, contentHeight] = this._bin.get_content_box().get_size();
                const [mX1, mX2] = [monitor.x, monitor.x + monitor.width];
                const [mY1, mY2] = [monitor.y, monitor.y + monitor.height];
                const [wX1, wX2] = [this._workarea.x, this._workarea.x + this._workarea.width];
                const [wY1, wY2] = [this._workarea.y, this._workarea.y + this._workarea.height];
                const xScale = contentWidth / this._workarea.width;
                const yScale = contentHeight / this._workarea.height;
                const leftOffset = wX1 - mX1;
                const topOffset = wY1 - mY1;
                const rightOffset = mX2 - wX2;
                const bottomOffset = mY2 - wY2;

                const contentBox = new Clutter.ActorBox();
                contentBox.set_origin(-leftOffset * xScale, -topOffset * yScale);
                contentBox.set_size(
                    contentWidth + (leftOffset + rightOffset) * xScale,
                    contentHeight + (topOffset + bottomOffset) * yScale);

                this._backgroundGroup.allocate(contentBox);
                /* eslint-enable no-invalid-this */
            });

        this._methodInjections.addWithLabel(Labels.MAIN_DASH, WorkspacesView.WorkspacesView.prototype,
            '_getFirstFitAllWorkspaceBox', function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                const box = originalFunction.call(this, ...args);
                if (Docking.DockManager.settings.dockFixed ||
                    this._monitorIndex === Main.layoutManager.primaryIndex)
                    return box;

                const dock = Docking.DockManager.getDefault().getDockByMonitor(this._monitorIndex);
                if (!dock)
                    return box;

                if (dock.isHorizontal) {
                    const [, preferredHeight] = dock.get_preferred_height(box.get_width());
                    box.y2 -= preferredHeight;
                    if (dock.position === St.Side.TOP)
                        box.set_origin(box.x1, box.y1 + preferredHeight);
                } else {
                    const [, preferredWidth] = dock.get_preferred_width(box.get_height());
                    box.x2 -= preferredWidth / 2;
                    if (dock.position === St.Side.LEFT)
                        box.set_origin(box.x1 + preferredWidth, box.y1);
                }
                return box;
                /* eslint-enable no-invalid-this */
            });

        if (Main.layoutManager._startingUp) {
            this._signalsHandler.removeWithLabel(Labels.STARTUP_ANIMATION);
            this._prepareStartupAnimation();

            if (manager.settings.disableOverviewOnStartup) {
                try {
                    manager._startupOverviewOverride.setTemporary(false);
                    Main.overview._overview.controls._stateAdjustment.value =
                        OverviewControls.ControlsState.HIDDEN;
                } catch (error) {
                    manager._runCleanupTasks([
                        ['startup overview state', () => manager._restoreStartupOverview()],
                    ]);
                    throw error;
                }
            } else {
                manager._restoreStartupOverview();
            }

            this._signalsHandler.addWithLabel(Labels.STARTUP_ANIMATION,
                Main.layoutManager, 'startup-complete', () => {
                    manager._runCleanupTasks([
                        ['startup animation signal', () =>
                            this._signalsHandler.removeWithLabel(Labels.STARTUP_ANIMATION)],
                        ['startup overview state', () => manager._restoreStartupOverview()],
                        ['startup animation', () => this._runStartupAnimation()],
                    ]);
                });
        } else {
            this._signalsHandler.removeWithLabel(Labels.STARTUP_ANIMATION);
            manager._restoreStartupOverview();
        }
    }

    restoreDash(bestEffort = false) {
        if (!this._prepared)
            return [];

        this._prepared = false;
        const oldDash = this._oldDash;

        const errors = runCleanupTasks([
            ['old Dash signals', () =>
                this._signalsHandler?.removeWithLabel(Labels.OLD_DASH_CHANGES)],
            ['startup animation signal', () =>
                this._signalsHandler?.removeWithLabel(Labels.STARTUP_ANIMATION)],
            ['main Dash method injections', () =>
                this._methodInjections?.removeWithLabel(Labels.MAIN_DASH)],
            ['main Dash vfunc injections', () =>
                this._vfuncInjections?.removeWithLabel(Labels.MAIN_DASH)],
            ['main Dash property injections', () =>
                this._propertyInjections?.removeWithLabel(Labels.MAIN_DASH)],
            ['overview layout Dash', () => {
                if (oldDash)
                    this._overviewControls.layout_manager._dash = oldDash;
            }],
            ['overview controls Dash', () => {
                if (oldDash)
                    this._overviewControls.dash = oldDash;
            }],
            ['search controller applications button', () => {
                if (oldDash)
                    this._searchController._showAppsButton = oldDash.showAppsButton;
            }],
            ['stock Dash visibility', () => oldDash?.show()],
            ['stock Dash height', () => oldDash?.set_height(-1)],
            ['stock Dash maximum height', () => {
                if (oldDash)
                    oldDash._maxHeight = -1;
            }],
        ], (error, operation) => logError(error, `XDock cleanup: ${operation}`));

        if (!bestEffort && errors.length) {
            this._prepared = true;
            throw errors[0].error;
        }
        return errors;
    }

    overrideAppMenus() {
        this._methodInjections.add(AppMenu.AppMenu.prototype,
            '_updateFavoriteItem', function (originalFunction, ...args) {
                /* eslint-disable no-invalid-this */
                originalFunction.call(this, ...args);
                if (!this._toggleFavoriteItem.visible)
                    return;

                const {id} = this._app;
                this._toggleFavoriteItem.label.text = this._appFavorites.isFavorite(id)
                    ? _('Unpin') : __('Pin to Dock');
                /* eslint-enable no-invalid-this */
            });
    }

    destroy() {
        const errors = runCleanupTasks([
            ['overview zoom', () => this._motion?.destroy()],
            ['stock Dash restoration', () => this.restoreDash(true)],
            ['overview signals', () => this._signalsHandler?.destroy()],
            ['overview method injections', () => this._methodInjections?.destroy()],
            ['overview vfunc injections', () => this._vfuncInjections?.destroy()],
            ['overview property injections', () => this._propertyInjections?.destroy()],
        ], (error, operation) => logError(error, `Destroying overview integration ${operation}`));

        this._motion = null;
        this._oldDash = null;
        this._signalsHandler = null;
        this._methodInjections = null;
        this._vfuncInjections = null;
        this._propertyInjections = null;
        this._manager = null;
        return errors;
    }
}
