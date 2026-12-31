// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    GLib,
    Meta,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    Layout,
    Main,
} from './dependencies/shell/ui.js';

import {Docking} from './imports.js';
import {runCleanupTasks} from './lifecycle.js';

/**
 * Owns edge-reveal triggers for one XDock instance:
 * - Meta.Barrier + Layout.PressureBarrier for pressure-based reveal
 * - Cursor edge dwell for non-pressure reveal
 * - Event-driven post-trigger pointer leave monitor (zero polling timers)
 */
export class DockRevealTriggers {
    constructor(dock) {
        this._dock = dock;
        this._pressureBarrier = null;
        this._barrier = null;
        this._removeBarrierTimeoutId = 0;

        this._dockDwellTracker = null;
        this._dockDwellSignalId = 0;
        this._dockDwellTimeoutId = 0;
        this._dockDwelling = false;
        this._dockDwellUserTime = 0;

        this._leaveTracker = null;
        this._leaveCursorId = 0;
        this._leaveHoverId = 0;
        this._onlyStrip = false;
        this._leaving = false;
    }

    // The slide-out of a dock that never hides is not a state of the dock.
    get leaving() {
        return this._leaving;
    }

    get dwellTimeoutId() {
        return this._dockDwellTimeoutId;
    }

    get dwellSignalId() {
        return this._dockDwellSignalId;
    }

    updateAutoHideBarriers() {
        this._stopDockDwell();
        this.updatePressureBarrier();
        this.updateBarrier();
        this._setupDockDwellIfNeeded();
    }

    updatePressureBarrier() {
        const {settings} = Docking.DockManager;

        if (this._pressureBarrier) {
            this._pressureBarrier.disconnectObject(this);
            this._pressureBarrier.destroy();
            this._pressureBarrier = null;
        }

        if (this._barrier) {
            this._barrier.destroy();
            this._barrier = null;
        }

        if (this._dock._autohideIsEnabled && settings.requirePressureToShow) {
            this._pressureBarrier = new Layout.PressureBarrier(
                settings.pressureThreshold, settings.showDelay * 1000,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
            this._pressureBarrier.connectObject('trigger', () => {
                if (!settings.autohideInFullscreen && this._dock._monitor.inFullscreen)
                    return;
                this._onPressureSensed();
            }, this);
        }
    }

    updateBarrier() {
        this.removeBarrier();

        const dock = this._dock;
        const {settings} = Docking.DockManager;

        if (!dock.hasMonitor)
            return;

        // Remove barrier in fullscreen with autohide disabled so the pointer
        // cannot get trapped on the monitor edge.
        if (dock._monitor.inFullscreen && !settings.autohideInFullscreen)
            return;

        if (this._pressureBarrier && typeof this._pressureBarrier._reset === 'function') {
            this._pressureBarrier._reset();
            this._pressureBarrier._isTriggered = false;
        }

        if (dock._autohideIsEnabled && settings.requirePressureToShow &&
            this._pressureBarrier && dock._dockState === Docking.State.HIDDEN) {
            let x1, x2, y1, y2, direction;
            const monitor = dock._monitor;
            const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);

            if (dock._position === St.Side.LEFT) {
                x1 = monitor.x + 1;
                x2 = x1;
                y1 = workArea.y + 1;
                y2 = workArea.y + workArea.height - 1;
                direction = Meta.BarrierDirection.POSITIVE_X;
            } else if (dock._position === St.Side.RIGHT) {
                x1 = monitor.x + monitor.width - 1;
                x2 = x1;
                y1 = workArea.y + 1;
                y2 = workArea.y + workArea.height - 1;
                direction = Meta.BarrierDirection.NEGATIVE_X;
            } else if (dock._position === St.Side.TOP) {
                x1 = workArea.x + 1;
                x2 = workArea.x + workArea.width - 1;
                y1 = monitor.y;
                y2 = y1;
                direction = Meta.BarrierDirection.POSITIVE_Y;
            } else if (dock._position === St.Side.BOTTOM) {
                x1 = workArea.x + 1;
                x2 = workArea.x + workArea.width - 1;
                y1 = monitor.y + monitor.height;
                y2 = y1;
                direction = Meta.BarrierDirection.NEGATIVE_Y;
            }

            this._barrier = new Meta.Barrier({
                backend: global.backend,
                x1,
                x2,
                y1,
                y2,
                directions: direction,
            });
            this._pressureBarrier.addBarrier(this._barrier);
        }
    }

    scheduleBarrierRemoval() {
        this.cancelBarrierRemoval();
        this._removeBarrierTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 100, () => {
                this.removeBarrier();
                return GLib.SOURCE_REMOVE;
            });
    }

    cancelBarrierRemoval() {
        if (this._removeBarrierTimeoutId > 0) {
            GLib.source_remove(this._removeBarrierTimeoutId);
            this._removeBarrierTimeoutId = 0;
        }
    }

    removeBarrier() {
        if (this._barrier) {
            if (this._pressureBarrier)
                this._pressureBarrier.removeBarrier(this._barrier);
            this._barrier.destroy();
            this._barrier = null;
        }
        this._removeBarrierTimeoutId = 0;
        return GLib.SOURCE_REMOVE;
    }

    _setupDockDwellIfNeeded() {
        if (this._dock._autohideIsEnabled &&
            !Docking.DockManager.settings.requirePressureToShow) {
            this._dockDwellTracker = global.backend.get_cursor_tracker();
            this._dockDwellSignalId = this._dockDwellTracker.connect('position-invalidated', () => {
                const [x, y] = global.get_pointer();
                this._checkDockDwell(x, y);
            });
        }
    }

    _stopDockDwell() {
        this._cancelDockDwell();
        if (this._dockDwellSignalId)
            this._dockDwellTracker.disconnect(this._dockDwellSignalId);
        this._dockDwellSignalId = 0;
        this._dockDwellTracker = null;
        this._dockDwelling = false;
        this._dockDwellUserTime = 0;
    }

    _checkDockDwell(x, y) {
        const dock = this._dock;
        const monitor = dock._monitor;
        const axis = dock._isHorizontal ? y : x;
        const start = dock._isHorizontal ? monitor.y : monitor.x;
        const length = dock._isHorizontal ? monitor.height : monitor.width;
        const trailing = dock._position === St.Side.RIGHT || dock._position === St.Side.BOTTOM;
        let shouldDwell = false;
        if (axis === (trailing ? start + length - 1 : start)) {
            const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
            const cross = dock._isHorizontal ? x : y;
            const crossStart = dock._isHorizontal ? workArea.x : workArea.y;
            const crossLength = dock._isHorizontal ? workArea.width : workArea.height;
            shouldDwell = cross > crossStart && cross < crossStart + crossLength;
        }

        if (shouldDwell) {
            if (!this._dockDwelling && !dock._box.hover && this._dockDwellTimeoutId === 0) {
                const focusWindow = global.display.focus_window;
                this._dockDwellUserTime = focusWindow ? focusWindow.user_time : 0;

                this._dockDwellTimeoutId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT,
                    Docking.DockManager.settings.showDelay * 1000,
                    this._dockDwellTimeout.bind(this));
                GLib.Source.set_name_by_id(this._dockDwellTimeoutId,
                    '[xdock] this._dockDwellTimeout');
            }
            this._dockDwelling = true;
        } else {
            this._cancelDockDwell();
            this._dockDwelling = false;
        }
    }

    _cancelDockDwell() {
        if (this._dockDwellTimeoutId !== 0) {
            GLib.source_remove(this._dockDwellTimeoutId);
            this._dockDwellTimeoutId = 0;
        }
    }

    _dockDwellTimeout() {
        this._dockDwellTimeoutId = 0;

        if (!Docking.DockManager.settings.autohideInFullscreen &&
            this._dock._monitor.inFullscreen)
            return GLib.SOURCE_REMOVE;

        if (Main.modalCount > (Main.overview.visible ? 1 : 0))
            return GLib.SOURCE_REMOVE;

        const focusWindow = global.display.focus_window;
        const currentUserTime = focusWindow ? focusWindow.user_time : 0;
        if (currentUserTime !== this._dockDwellUserTime)
            return GLib.SOURCE_REMOVE;

        this._onPressureSensed();
        return GLib.SOURCE_REMOVE;
    }

    _stopLeaveMonitor() {
        if (this._leaveCursorId && this._leaveTracker)
            this._leaveTracker.disconnect(this._leaveCursorId);
        this._leaveCursorId = 0;
        this._leaveTracker = null;

        if (this._leaveHoverId && this._dock?._box)
            this._dock._box.disconnect(this._leaveHoverId);
        this._leaveHoverId = 0;
    }

    _pointerInEdgeBand(x, y) {
        const dock = this._dock;
        const monitor = dock._monitor;
        const box = dock._staticBox;
        if (this._onlyStrip)
            return x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2;

        switch (dock._position) {
        case St.Side.LEFT:
            return x <= box.x2 && x >= monitor.x &&
                y >= monitor.y && y <= monitor.y + monitor.height;
        case St.Side.RIGHT:
            return x >= box.x1 && x <= monitor.x + monitor.width &&
                y >= monitor.y && y <= monitor.y + monitor.height;
        case St.Side.TOP:
            return x >= monitor.x && x <= monitor.x + monitor.width &&
                y <= box.y2 && y >= monitor.y;
        case St.Side.BOTTOM:
            return x >= monitor.x && x <= monitor.x + monitor.width &&
                y >= box.y1 && y <= monitor.y + monitor.height;
        default:
            return false;
        }
    }

    _checkPostTriggerLeave() {
        const dock = this._dock;
        if (!dock?._box) {
            this._stopLeaveMonitor();
            return;
        }
        if (dock._box.hover) {
            // From here on autohide follows the pointer. Without autohide
            // nothing else does.
            if (dock._autohideIsEnabled)
                this._stopLeaveMonitor();
            return;
        }
        const [x, y] = global.get_pointer();
        if (this._pointerInEdgeBand(x, y))
            return;

        if (dock._autohideIsEnabled) {
            this._stopLeaveMonitor();
            dock._hoverChanged();
        } else if (!dock._menuOpened) {
            this._stopLeaveMonitor();
            if (Docking.DockManager.settings.dockFixed)
                this._coverFixedDock();
            else
                dock._updateDashVisibility();
        }
    }

    // A push against the edge reveals the dock from anywhere along it, so the
    // whole edge keeps it. For a dock that somebody else brought in only the place
    // in its strip counts.
    _startLeaveMonitor(onlyStrip = false) {
        // Event-driven post-trigger monitor: if the user retreats from the
        // dock band before hovering the dock itself, hide immediately when the
        // cursor moves out instead of polling on a 250ms timer.
        this._stopLeaveMonitor();
        this._onlyStrip = onlyStrip;
        const dock = this._dock;
        if (dock._box.hover && dock._autohideIsEnabled)
            return;

        this._leaveTracker = global.backend.get_cursor_tracker();
        this._leaveCursorId = this._leaveTracker.connect('position-invalidated',
            () => this._checkPostTriggerLeave());
        this._leaveHoverId = dock._box.connect('notify::hover', () => {
            if (dock._box.hover && dock._autohideIsEnabled)
                this._stopLeaveMonitor();
        });
    }

    _onPressureSensed() {
        this._show();
    }

    _show(onlyStrip = false) {
        if (Main.overview.visibleTarget)
            return;

        this._startLeaveMonitor(onlyStrip);
        this._dock._show();
    }

    reveal() {
        if (Docking.DockManager.settings.dockFixed)
            this._uncoverFixedDock();
        else
            this._show(true);
    }

    // A dock that never hides is hidden by the Shell under a full-screen
    // window. Its strip is reserved, so the dock itself has to stay where it
    // is: a slide of the container would resize the other windows.
    _uncoverFixedDock() {
        const {dash} = this._dock;
        if (!this._dock.visible)
            dash.set(this._offScreen());
        this._leaving = false;
        this._dock.show();
        this._startLeaveMonitor(true);
        dash.ease({
            translation_x: 0,
            translation_y: 0,
            duration: Docking.DockManager.settings.animationTime * 1000,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        Docking.DockManager.getDefault().dockVisibilityChanged();
    }

    _coverFixedDock() {
        const dock = this._dock;
        // The full-screen window can be gone, and the dock with it back for good.
        if (this._leaving || !dock.visible || !dock._monitor.inFullscreen)
            return;

        this._leaving = true;
        dock.dash.ease({
            ...this._offScreen(),
            duration: Docking.DockManager.settings.animationTime * 1000,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            onStopped: () => {
                // Brought in again, or on its way out with the whole dock.
                if (!this._leaving)
                    return;
                this._leaving = false;
                dock.dash.set({translation_x: 0, translation_y: 0});
                Main.layoutManager._updateVisibility();
            },
        });
        Docking.DockManager.getDefault().dockVisibilityChanged();
    }

    _offScreen() {
        const {_box: box, _position: position} = this._dock;
        const [x, y] = {
            [St.Side.LEFT]: [-box.width, 0],
            [St.Side.RIGHT]: [box.width, 0],
            [St.Side.TOP]: [0, -box.height],
            [St.Side.BOTTOM]: [0, box.height],
        }[position];
        return {translation_x: x, translation_y: y};
    }

    destroy() {
        this._leaving = false;
        const errors = runCleanupTasks([
            ['post-trigger leave monitor', () => this._stopLeaveMonitor()],
            ['dock dwell', () => this._stopDockDwell()],
            ['barrier timeout', () => this.cancelBarrierRemoval()],
            ['barrier detachment', () => {
                if (this._barrier && this._pressureBarrier)
                    this._pressureBarrier.removeBarrier(this._barrier);
            }],
            ['barrier', () => {
                this._barrier?.destroy();
                this._barrier = null;
            }],
            ['pressure barrier signals', () =>
                this._pressureBarrier?.disconnectObject(this)],
            ['pressure barrier', () => {
                this._pressureBarrier?.destroy();
                this._pressureBarrier = null;
            }],
        ], (error, operation) => logError(error, `Destroying dock triggers ${operation}`));

        this._dock = null;
        return errors;
    }
}
