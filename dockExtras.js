// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Gio,
    GLib,
    Meta,
    Shell,
} from './dependencies/gi.js';

import {Main} from './dependencies/shell/ui.js';

import {Docking, Utils} from './imports.js';
import {runCleanupTasks, startFeature} from './lifecycle.js';
import {HeldSuper} from './superKey.js';

const NUM_HOTKEYS = 10;

// Shell starts pinned apps with the same keys as XDock. Of two equal shortcuts
// Mutter takes any one, so Shell's step aside while XDock's are on.
const SHELL_HOT_KEYS = Object.freeze({
    'switch-to-application-': '_switchToApplication',
    'open-new-window-application-': '_openNewApplicationWindow',
});

const Labels = Object.freeze({
    ISOLATION: Symbol('isolation'),
    ISOLATION_SIGNALS: Symbol('isolation-signals'),
});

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
        this._heldSuper = null;
    }

    enable() {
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
        this._addKeybinding('launcher-shortcut', () => this._toggleLauncher(),
            Shell.ActionMode.POPUP);
    }

    destroy() {
        return runCleanupTasks([
            ['held Super key', () => this._followSuper(false)],
            ['number overlays', () => {
                for (const dock of [...this._overlayTimeouts.keys()]) {
                    this._endOverlayTimeout(dock);
                    this._endOverlay(dock);
                }
            }],
            ['keybindings', () => this._removeRegisteredKeybindings()],
            ['Shell keybindings', () => this._returnShellHotKeys()],
            ['shortcut signals', () => this._signalsHandler?.destroy()],
        ], (error, operation) =>
            logError(error, `Destroying keyboard shortcuts ${operation}`));
    }

    _addKeybinding(name, callback, otherModes = Shell.ActionMode.NONE) {
        this._registeredKeybindings.add(name);
        Main.wm.addKeybinding(name, Docking.DockManager.settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | otherModes,
            callback);
    }

    // The dock the user looks at, where the pointer is.
    get _dockInUse() {
        const manager = Docking.DockManager.getDefault();
        const monitor = Main.layoutManager.findMonitorForPoint(...global.get_pointer());
        return manager.getDockByMonitor(monitor?.index) ?? manager.mainDock;
    }

    // The same key closes the launcher, and does nothing over another menu.
    _toggleLauncher() {
        const manager = Docking.DockManager.getDefault();
        if (Main.actionMode !== Shell.ActionMode.POPUP || manager.appLauncher?.isOpen)
            manager.toggleLauncher(this._dockInUse);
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
                    const dock = this._dockInUse;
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
        const errors = this._removeRegisteredKeybindings(name => name.startsWith('app-'));
        this._returnShellHotKeys();
        if (!this._hotKeysEnabled && errors.length === 0)
            return;

        if (errors.length)
            throw errors[0].error;
        this._hotKeysEnabled = false;
    }

    _optionalNumberOverlay() {
        const {settings} = Docking.DockManager;
        this._checkHotkeysOptions();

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

        this._followSuper(settings.hotKeys && settings.hotkeysOverlay);
    }

    // The numbers show on the dock in use for as long as Super is held.
    _followSuper(follow) {
        if (!follow) {
            this._heldSuper?.destroy();
            this._heldSuper = null;
            return;
        }

        let dock = null;
        this._heldSuper ??= new HeldSuper({
            onHeld: () => {
                dock = this._dockInUse;
                this._endOverlayTimeout(dock);
                dock.dash.toggleNumberOverlay(true);
                if (Docking.DockManager.settings.hotkeysShowDock && !dock._monitor.inFullscreen)
                    dock.dash.holdVisible(this);
            },
            onReleased: () => {
                this._endOverlayTimeout(dock);
                dock.dash.toggleNumberOverlay(false);
                dock.dash.releaseVisible(this);
                dock = null;
            },
        });
    }

    _endOverlayTimeout(dock) {
        const sourceId = this._overlayTimeouts.get(dock);
        if (sourceId)
            GLib.source_remove(sourceId);
        this._overlayTimeouts.delete(dock);
    }

    _endOverlay(dock) {
        dock.dash.toggleNumberOverlay(false);
        dock._updateDashVisibility();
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

            this._endOverlayTimeout(dock);
            const timeout = settings.shortcutTimeout * 1000;
            const sourceId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, timeout, () => {
                    this._overlayTimeouts.delete(dock);
                    this._endOverlay(dock);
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
    }

    enable() {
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
        startFeature('workspace isolation', () => this._isolate(), () => this._disable());
    }

    _isolate() {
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

    _disable() {
        this._signalsHandler.removeWithLabel(Labels.ISOLATION_SIGNALS);
        this._injectionsHandler.removeWithLabel(Labels.ISOLATION);
    }

    destroy() {
        return runCleanupTasks([
            ['isolation signals', () => this._signalsHandler?.destroy()],
            ['isolation injections', () => this._injectionsHandler?.destroy()],
        ], (error, operation) =>
            logError(error, `Destroying workspace isolation ${operation}`));
    }
}
