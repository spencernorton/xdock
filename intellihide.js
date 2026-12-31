// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    GLib,
    Meta,
    Shell,
} from './dependencies/gi.js';

import {
    Docking,
    Utils,
} from './imports.js';

const {signals: Signals} = imports;

// A good compromise between reactivity and efficiency; to be tuned.
const INTELLIHIDE_CHECK_INTERVAL = 100;

const OverlapStatus = Object.freeze({
    UNDEFINED: -1,
    FALSE: 0,
    TRUE: 1,
});

const IntellihideMode = Object.freeze({
    ALL_WINDOWS: 0,
    FOCUS_APPLICATION_WINDOWS: 1,
    MAXIMIZED_WINDOWS: 2,
    ALWAYS_ON_TOP: 3,
});

const HANDLED_WINDOW_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DOCK,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.TOOLBAR,
    Meta.WindowType.MENU,
    Meta.WindowType.UTILITY,
    Meta.WindowType.SPLASHSCREEN,
    Meta.WindowType.DROPDOWN_MENU,
]);

// List of applications, ignore windows of these applications in considering intellihide
const IGNORE_APPS = new Set(['com.rastersoft.ding', 'com.desktop.ding']);

// Reports changes in window overlap with the dock's target box.
export class Intellihide {
    constructor(monitorIndex) {
        // Load settings
        this._monitorIndex = monitorIndex;

        this._signalsHandler = new Utils.GlobalSignalsHandler();
        this._tracker = Shell.WindowTracker.get_default();

        this._isEnabled = false;
        this._status = OverlapStatus.UNDEFINED;
        this._targetBox = null;

        this._checkOverlapTimeoutContinue = false;
        this._checkOverlapTimeoutId = 0;

        this._trackedWindows = new Map();
    }

    destroy() {
        this.disable();
    }

    set monitorIndex(monitorIndex) {
        this._monitorIndex = monitorIndex;
    }

    enable() {
        if (this._isEnabled)
            return;

        this._isEnabled = true;
        this._status = OverlapStatus.UNDEFINED;
        this._signalsHandler.add([
            global.display,
            'window-created',
            this._windowCreated.bind(this),
        ], [
            // Catch late-attached window actors whose compositor private was not
            // yet available at window-created time.
            global.window_group,
            'child-added',
            (_group, child) => {
                if (child instanceof Meta.WindowActor) {
                    this._addWindowSignals(child);
                    this._checkOverlap();
                }
            },
        ], [
            global.display,
            'restacked',
            this._checkOverlap.bind(this),
        ], [
            // Focus can change without restacking always-on-top windows.
            this._tracker,
            'notify::focus-app',
            this._checkOverlap.bind(this),
        ], [
            Utils.getMonitorManager(),
            'monitors-changed',
            this._checkOverlap.bind(this),
        ], [
            global.display,
            'window-entered-monitor',
            (_dpy, monitorIndex) => {
                if (monitorIndex === this._monitorIndex)
                    this._checkOverlap();
            },
        ], [
            global.display,
            'window-left-monitor',
            (_dpy, monitorIndex) => {
                if (monitorIndex === this._monitorIndex)
                    this._checkOverlap();
            },
        ]);
        for (const wa of global.get_window_actors())
            this._addWindowSignals(wa);
        this._doCheckOverlap();
    }

    disable() {
        this._isEnabled = false;
        this._signalsHandler.clear();

        for (const wa of this._trackedWindows.keys())
            this._removeWindowSignals(wa);

        if (this._checkOverlapTimeoutId > 0) {
            GLib.source_remove(this._checkOverlapTimeoutId);
            this._checkOverlapTimeoutId = 0;
        }
        this._checkOverlapTimeoutContinue = false;
    }

    _windowCreated(display, metaWindow) {
        this._addWindowSignals(metaWindow.get_compositor_private());
        this._doCheckOverlap();
    }

    _addWindowSignals(wa) {
        if (!wa || this._trackedWindows.has(wa) || !this._handledWindow(wa))
            return;

        this._trackedWindows.set(wa, [
            wa.connect('notify::allocation', () => {
                if (wa.get_meta_window()?.get_monitor() === this._monitorIndex)
                    this._checkOverlap();
            }),
            wa.connect('destroy', () => this._removeWindowSignals(wa)),
        ]);
    }

    _removeWindowSignals(wa) {
        const signalIds = this._trackedWindows.get(wa);
        if (signalIds) {
            signalIds.forEach(id => wa.disconnect(id));
            this._trackedWindows.delete(wa);
        }
    }

    updateTargetBox(box) {
        this._targetBox = box;
        this._checkOverlap();
    }

    forceUpdate() {
        this._status = OverlapStatus.UNDEFINED;
        this._doCheckOverlap();
    }

    getOverlapStatus() {
        return this._status === OverlapStatus.TRUE;
    }

    _checkOverlap() {
        if (!this._isEnabled || !this._targetBox)
            return;

        /* Limit the number of calls to the doCheckOverlap function */
        if (this._checkOverlapTimeoutId) {
            this._checkOverlapTimeoutContinue = true;
            return;
        }

        this._checkOverlapTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, INTELLIHIDE_CHECK_INTERVAL, () => {
                if (this._checkOverlapTimeoutContinue) {
                    this._checkOverlapTimeoutContinue = false;
                    this._doCheckOverlap();
                    return this._isEnabled ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
                }
                this._checkOverlapTimeoutId = 0;
                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(this._checkOverlapTimeoutId, '[xdock] window overlap throttle');
        this._doCheckOverlap();
    }

    _doCheckOverlap() {
        if (!this._isEnabled || !this._targetBox)
            return;

        let overlaps = OverlapStatus.FALSE;
        const windows = global.get_window_actors().filter(wa => this._handledWindow(wa));

        if (windows.length > 0) {
            /*
             * Get the top window on the monitor where the dock is placed.
             * The idea is that we dont want to overlap with the windows of the topmost application,
             * event is it's not the focused app -- for instance because in multimonitor the user
             * select a window in the secondary monitor.
             */

            let topWindow = null;
            for (let i = windows.length - 1; i >= 0; i--) {
                const metaWin = windows[i].get_meta_window();
                if (metaWin.get_monitor() === this._monitorIndex) {
                    topWindow = metaWin;
                    break;
                }
            }

            if (topWindow) {
                const topApp = this._tracker.get_window_app(topWindow);
                // If there isn't a focused app, use that of the window on top
                const focusApp = this._tracker.focus_app || topApp;
                const currentWorkspace = global.workspace_manager.get_active_workspace_index();
                const {intellihideMode} = Docking.DockManager.settings;
                const focusWindow = global.display.get_focus_window();

                for (const wa of windows) {
                    const win = wa.get_meta_window();

                    if (win && this._intellihideFilterInteresting(
                        win, focusApp, topApp, currentWorkspace, intellihideMode, focusWindow)) {
                        const rect = win.get_frame_rect();

                        const test = (rect.x < this._targetBox.x2) &&
                                   (rect.x + rect.width >= this._targetBox.x1) &&
                                   (rect.y < this._targetBox.y2) &&
                                   (rect.y + rect.height >= this._targetBox.y1);

                        if (test) {
                            overlaps = OverlapStatus.TRUE;
                            break;
                        }
                    }
                }
            }
        }

        if (this._status !== overlaps) {
            this._status = overlaps;
            this.emit('status-changed', this._status);
        }
    }

    // Filter interesting windows to be considered for intellihide.
    // Consider all windows visible on the current workspace.
    // Optionally skip windows of other applications
    _intellihideFilterInteresting(
        metaWin, focusApp, topApp, currentWorkspace, intellihideMode, focusWindow) {
        const workspace = metaWin.get_workspace();
        if (!workspace)
            return false;
        const workspaceIndex = workspace.index();

        // Depending on the intellihide mode, exclude non-relevant windows
        switch (intellihideMode) {
        case IntellihideMode.ALL_WINDOWS:
            // Do nothing
            break;

        case IntellihideMode.FOCUS_APPLICATION_WINDOWS:
            // Skip windows of other apps
            if (focusApp) {
                // The DropDownTerminal extension is not an application per se
                // so we match its window by wm class instead
                if (metaWin.get_wm_class() === 'DropDownTerminalWindow')
                    return true;

                const currentApp = this._tracker.get_window_app(metaWin);

                // Consider half maximized windows side by side
                // and windows which are always-on-top
                if (currentApp !== focusApp && currentApp !== topApp &&
                    !((focusWindow && focusWindow.maximized_vertically &&
                       !focusWindow.maximized_horizontally) &&
                     (metaWin.maximized_vertically && !metaWin.maximized_horizontally) &&
                     metaWin.get_monitor() === focusWindow.get_monitor()) &&
                        !metaWin.is_above())
                    return false;
            }
            break;

        case IntellihideMode.MAXIMIZED_WINDOWS:
            // Skip unmaximized windows
            if (!metaWin.maximized_vertically && !metaWin.maximized_horizontally && !metaWin.fullscreen)
                return false;
            break;

        case IntellihideMode.ALWAYS_ON_TOP:
            // Always on top, except for fullscreen windows
            if (focusApp && !focusWindow?.fullscreen)
                return false;
            break;
        }

        return workspaceIndex === currentWorkspace && metaWin.showing_on_its_workspace();
    }

    // Filter windows by type
    // inspired by Opacify@gnome-shell.localdomain.pl
    _handledWindow(wa) {
        const metaWindow = wa.get_meta_window();

        if (!metaWindow)
            return false;

        // The DING extension desktop window needs to be excluded
        // so we match its window by application id and window property.
        const wmApp = metaWindow.get_gtk_application_id();
        if (IGNORE_APPS.has(wmApp) && metaWindow.is_skip_taskbar())
            return false;

        // The DropDownTerminal extension uses the POPUP_MENU window type hint
        // so we match its window by wm class instead
        if (metaWindow.get_wm_class() === 'DropDownTerminalWindow')
            return true;

        return HANDLED_WINDOW_TYPES.has(metaWindow.get_window_type());
    }
}

Signals.addSignalMethods(Intellihide.prototype);
