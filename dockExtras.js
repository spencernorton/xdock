// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    Gio,
    GLib,
    Meta,
    Shell,
} from './dependencies/gi.js';

import {
    Main,
    WorkspaceSwitcherPopup,
} from './dependencies/shell/ui.js';

import {Docking, Utils} from './imports.js';
import {LifecycleState, runCleanupTasks} from './lifecycle.js';

const NUM_HOTKEYS = 10;

// Shell starts pinned apps with the same keys as XDock. Of two equal shortcuts
// Mutter takes any one, so Shell's step aside while XDock's are on.
const SHELL_HOT_KEYS = Object.freeze({
    'switch-to-application-': '_switchToApplication',
    'open-new-window-application-': '_openNewApplicationWindow',
});

const ScrollAction = Object.freeze({
    DO_NOTHING: 0,
    CYCLE_WINDOWS: 1,
    SWITCH_WORKSPACE: 2,
});

const Labels = Object.freeze({
    ISOLATION: Symbol('isolation'),
    ISOLATION_SIGNALS: Symbol('isolation-signals'),
    WORKSPACE_SWITCH_SCROLL: Symbol('workspace-switch-scroll'),
});

/**
 * Per-dock scroll-to-switch-workspace handler.
 */
export class WorkspaceScrollController {
    constructor(dock) {
        this._dock = dock;
        this._signalsHandler = new Utils.GlobalSignalsHandler();
        this._deadTimeId = 0;
        this._workspaceSwitcherPopup = null;
    }

    sync() {
        const enabled = Docking.DockManager.settings.scrollAction ===
            ScrollAction.SWITCH_WORKSPACE;
        if (enabled)
            this._enable();
        else
            this._disable();
    }

    _enable() {
        this._signalsHandler.removeWithLabel(Labels.WORKSPACE_SWITCH_SCROLL);
        this._signalsHandler.addWithLabel(Labels.WORKSPACE_SWITCH_SCROLL,
            this._dock._box, 'scroll-event', (_actor, event) => this._onScrollEvent(event));
    }

    _disable() {
        this._signalsHandler.removeWithLabel(Labels.WORKSPACE_SWITCH_SCROLL);
        if (this._deadTimeId) {
            GLib.source_remove(this._deadTimeId);
            this._deadTimeId = 0;
        }
    }

    _onScrollEvent(event) {
        if (Main.overview.visible)
            return Clutter.EVENT_PROPAGATE;

        const activeWs = global.workspace_manager.get_active_workspace();
        let direction = null;

        let prevDirection, nextDirection;
        if (global.workspace_manager.layout_columns > global.workspace_manager.layout_rows) {
            prevDirection = Meta.MotionDirection.UP;
            nextDirection = Meta.MotionDirection.DOWN;
        } else {
            prevDirection = Meta.MotionDirection.LEFT;
            nextDirection = Meta.MotionDirection.RIGHT;
        }

        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
            direction = prevDirection;
            break;
        case Clutter.ScrollDirection.DOWN:
            direction = nextDirection;
            break;
        case Clutter.ScrollDirection.SMOOTH: {
            const [, dy] = event.get_scroll_delta();
            if (dy < 0)
                direction = prevDirection;
            else if (dy > 0)
                direction = nextDirection;
            break;
        }
        }

        if (!direction)
            return Clutter.EVENT_PROPAGATE;

        if (this._deadTimeId)
            return Clutter.EVENT_PROPAGATE;

        this._deadTimeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._deadTimeId = 0;
            return GLib.SOURCE_REMOVE;
        });

        const ws = activeWs.get_neighbor(direction);
        if (!Main.wm._workspaceSwitcherPopup) {
            Main.wm._workspaceSwitcherPopup =
                new WorkspaceSwitcherPopup.WorkspaceSwitcherPopup();
            this._workspaceSwitcherPopup = Main.wm._workspaceSwitcherPopup;

            this._signalsHandler.add(Main.wm._workspaceSwitcherPopup, 'destroy', actor => {
                this._workspaceSwitcherPopup = null;
                if (Main.wm._workspaceSwitcherPopup === actor)
                    delete Main.wm._workspaceSwitcherPopup;
            });
        }
        Main.wm._workspaceSwitcherPopup.reactive = false;
        Main.wm.actionMoveWorkspace(ws);

        if (!Main.overview.visible)
            Main.wm._workspaceSwitcherPopup.display(ws.index());

        return Clutter.EVENT_STOP;
    }

    destroyPopup() {
        this._workspaceSwitcherPopup?.destroy();
        this._workspaceSwitcherPopup = null;
    }

    destroy() {
        const errors = runCleanupTasks([
            ['workspace scroll signals', () => this._signalsHandler?.destroy()],
            ['workspace switch timeout', () => {
                if (this._deadTimeId) {
                    GLib.source_remove(this._deadTimeId);
                    this._deadTimeId = 0;
                }
            }],
            ['workspace switcher popup', () => this.destroyPopup()],
        ], (error, operation) => logError(error, `Destroying workspace scroll ${operation}`));

        this._signalsHandler = null;
        this._dock = null;
        return errors;
    }
}

const comparableShortcut = shortcut => shortcut.toLowerCase()
    .replace(/<(control|primary)>/, '<ctrl>')
    .match(/<[^>]+>|[^<>]+/g)?.sort().join('') ?? '';

/**
 * Global dock keyboard hotkeys and number overlay timeouts.
 */
export class KeyboardShortcuts {
    constructor() {
        this._signalsHandler = null;
        this._registeredKeybindings = new Set();
        this._shellHotKeys = new Map();
        this._overlayTimeouts = new Map();
        this._hotKeysEnabled = false;
        this._shortcutIsSet = false;
        this._lifecycle = new LifecycleState(
            'keyboard shortcuts',
            () => this._cleanup(),
            (error, operation) => logError(error, `Destroying ${operation}`));
    }

    enable() {
        this._lifecycle.enable(() => this._initialize());
    }

    _initialize() {
        const {settings} = Docking.DockManager;
        this._signalsHandler = new Utils.GlobalSignalsHandler();
        if (settings.hotKeys)
            this._enableHotKeys();

        this._signalsHandler.add([
            settings,
            'changed::hot-keys',
            () => {
                if (settings.hotKeys)
                    this._enableHotKeys();
                else
                    this._disableHotKeys();
            },
        ]);

        this._optionalNumberOverlay();
    }

    destroy() {
        return this._lifecycle.destroy();
    }

    _cleanup() {
        return runCleanupTasks([
            ['number overlays', () => {
                for (const sourceId of this._overlayTimeouts.values())
                    GLib.source_remove(sourceId);
                this._overlayTimeouts.clear();
            }],
            ['keybindings', () => this._removeRegisteredKeybindings()],
            ['Shell keybindings', () => this._returnShellHotKeys()],
            ['shortcut signals', () => this._signalsHandler?.destroy()],
        ], (error, operation) =>
            logError(error, `Destroying keyboard shortcuts ${operation}`));
    }

    _addKeybinding(name, callback) {
        this._registeredKeybindings.add(name);
        Main.wm.addKeybinding(name, Docking.DockManager.settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            callback);
    }

    _removeRegisteredKeybindings(filter = () => true) {
        return runCleanupTasks(
            [...this._registeredKeybindings]
                .filter(filter)
                .map(name => [name, () => {
                    Main.wm.removeKeybinding(name);
                    this._registeredKeybindings.delete(name);
                }]),
            (error, name) => logError(error, `Removing keybinding ${name}`));
    }

    _enableHotKeys() {
        if (this._hotKeysEnabled)
            return;

        const keys = ['app-hotkey-', 'app-shift-hotkey-', 'app-ctrl-hotkey-'];
        this._takeShellHotKeys(keys);
        keys.forEach(key => {
            for (let i = 0; i < NUM_HOTKEYS; i++) {
                const appNum = i;
                this._addKeybinding(key + (i + 1), () => {
                    // The dock the user looks at, where the pointer is.
                    const manager = Docking.DockManager.getDefault();
                    const monitor = Main.layoutManager.findMonitorForPoint(...global.get_pointer());
                    const dock = manager.getDockByMonitor(monitor?.index) ?? manager.mainDock;
                    dock._activateApp(appNum);
                    this._showOverlay([dock]);
                });
            }
        });

        this._hotKeysEnabled = true;
    }

    _takeShellHotKeys(keys) {
        const {settings} = Docking.DockManager;
        const own = new Set(keys.flatMap(key => Array.from({length: NUM_HOTKEYS},
            (_, i) => settings.get_strv(key + (i + 1)))).flat().map(comparableShortcut));
        const shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell.keybindings'});
        for (const [prefix, method] of Object.entries(SHELL_HOT_KEYS)) {
            if (typeof Main.wm[method] !== 'function')
                continue;

            for (let i = 1; i < NUM_HOTKEYS; i++) {
                const name = prefix + i;
                if (!shellSettings.settings_schema.has_key(name) ||
                    !shellSettings.get_strv(name).some(key => own.has(comparableShortcut(key))))
                    continue;

                Main.wm.removeKeybinding(name);
                this._shellHotKeys.set(name, () => Main.wm.addKeybinding(name, shellSettings,
                    Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                    Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                    Main.wm[method].bind(Main.wm)));
            }
        }
    }

    _returnShellHotKeys() {
        for (const giveBack of this._shellHotKeys.values())
            giveBack();
        this._shellHotKeys.clear();
    }

    _disableHotKeys() {
        const errors = this._removeRegisteredKeybindings(name => name !== 'shortcut');
        this._returnShellHotKeys();
        if (!this._hotKeysEnabled && errors.length === 0)
            return;

        if (errors.length)
            throw errors[0].error;
        this._hotKeysEnabled = false;
    }

    _optionalNumberOverlay() {
        const {settings} = Docking.DockManager;
        if (settings.hotKeys &&
            (settings.hotkeysOverlay || settings.hotkeysShowDock))
            this._enableExtraShortcut();

        this._signalsHandler.add([
            settings,
            'changed::hot-keys',
            this._checkHotkeysOptions.bind(this),
        ], [
            settings,
            'changed::hotkeys-overlay',
            this._checkHotkeysOptions.bind(this),
        ], [
            settings,
            'changed::hotkeys-show-dock',
            this._checkHotkeysOptions.bind(this),
        ]);
    }

    _checkHotkeysOptions() {
        const {settings} = Docking.DockManager;

        if (settings.hotKeys &&
            (settings.hotkeysOverlay || settings.hotkeysShowDock))
            this._enableExtraShortcut();
        else
            this._disableExtraShortcut();
    }

    _enableExtraShortcut() {
        if (!this._shortcutIsSet) {
            this._addKeybinding('shortcut', () => this._showOverlay());
            this._shortcutIsSet = true;
        }
    }

    _disableExtraShortcut() {
        if (!this._shortcutIsSet && !this._registeredKeybindings.has('shortcut'))
            return;

        const errors = this._removeRegisteredKeybindings(name => name === 'shortcut');
        if (errors.length)
            throw errors[0].error;
        this._shortcutIsSet = false;
    }

    _showOverlay(docks = Docking.DockManager.allDocks) {
        const {settings} = Docking.DockManager;
        for (const dock of docks) {
            if (settings.hotkeysOverlay)
                dock.dash.toggleNumberOverlay(true);

            const existingId = this._overlayTimeouts.get(dock);
            if (existingId) {
                GLib.source_remove(existingId);
                this._overlayTimeouts.delete(dock);
            }

            const timeout = settings.shortcutTimeout * 1000;
            const sourceId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, timeout, () => {
                    this._overlayTimeouts.delete(dock);
                    dock.dash.toggleNumberOverlay(false);
                    dock._updateDashVisibility();
                    return GLib.SOURCE_REMOVE;
                });
            this._overlayTimeouts.set(dock, sourceId);

            if (settings.hotkeysShowDock) {
                const showDock = dock._intellihideIsEnabled || dock._autohideIsEnabled;
                if (showDock)
                    dock._show();
            }
        }
    }
}

/**
 * Workspace and monitor isolation coordinator across all active docks.
 *
 * Uses its own labeled GlobalSignalsHandler instead of calling
 * global.display.disconnectObject(dock.dash) so unrelated dash listeners are
 * never clobbered.
 */
export class WorkspaceIsolation {
    constructor() {
        this._signalsHandler = null;
        this._injectionsHandler = null;
        this._lifecycle = new LifecycleState(
            'workspace isolation',
            () => this._cleanup(),
            (error, operation) => logError(error, `Destroying ${operation}`));
    }

    enable() {
        this._lifecycle.enable(() => this._initialize());
    }

    _initialize() {
        const {settings} = Docking.DockManager;

        this._signalsHandler = new Utils.GlobalSignalsHandler();
        this._injectionsHandler = new Utils.InjectionsHandler();

        const updateAllDocks = () => {
            Docking.DockManager.allDocks.forEach(dock => {
                for (const icon of dock.dash.getAppIcons())
                    icon._updateWindows();
                dock.dash._queueRedisplay();
            });
            if (settings.isolateWorkspaces || settings.isolateMonitors)
                this._enable();
            else
                this._disable();
        };
        this._signalsHandler.add(
            [settings, 'changed::isolate-workspaces', updateAllDocks],
            [settings, 'changed::workspace-agnostic-urgent-windows', updateAllDocks],
            [settings, 'changed::isolate-monitors', updateAllDocks]
        );

        if (settings.isolateWorkspaces || settings.isolateMonitors)
            this._enable();
    }

    _enable() {
        this._disable();

        const queueAll = () => {
            for (const dock of Docking.DockManager.allDocks)
                dock.dash._queueRedisplay();
        };

        this._signalsHandler.addWithLabel(Labels.ISOLATION_SIGNALS,
            [global.display, 'restacked', queueAll],
            [global.display, 'window-marked-urgent', queueAll],
            [global.display, 'window-demands-attention', queueAll],
            [global.window_manager, 'switch-workspace', queueAll]);

        if (Docking.DockManager.settings.isolateMonitors) {
            this._signalsHandler.addWithLabel(Labels.ISOLATION_SIGNALS,
                global.display, 'window-entered-monitor', queueAll);
        }

        function IsolatedOverview() {
            /* eslint-disable no-invalid-this */
            const activeWorkspaceIndex =
                global.workspaceManager.get_active_workspace_index();
            const windows = this.get_windows().filter(w =>
                !w.skipTaskbar && w.get_workspace()?.index() === activeWorkspaceIndex);

            if (windows.length)
                return Main.activateWindow(windows[0]);
            return this.open_new_window(-1);
            /* eslint-enable no-invalid-this */
        }

        this._injectionsHandler.addWithLabel(Labels.ISOLATION,
            Shell.App.prototype,
            'activate',
            IsolatedOverview);
    }

    _disable(bestEffort = false) {
        const errors = runCleanupTasks([
            ['isolation display/window-manager signals', () =>
                this._signalsHandler?.removeWithLabel(Labels.ISOLATION_SIGNALS)],
            ['activation injection', () =>
                this._injectionsHandler?.removeWithLabel(Labels.ISOLATION)],
        ], (error, operation) =>
            logError(error, `Disabling workspace isolation ${operation}`));

        if (!bestEffort && errors.length)
            throw errors[0].error;
        return errors;
    }

    destroy() {
        return this._lifecycle.destroy();
    }

    _cleanup() {
        return runCleanupTasks([
            ['isolation state', () => this._disable(true)],
            ['isolation settings signals', () => this._signalsHandler?.destroy()],
            ['isolation injections', () => this._injectionsHandler?.destroy()],
        ], (error, operation) =>
            logError(error, `Destroying workspace isolation ${operation}`));
    }
}
