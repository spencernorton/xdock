// timeout: 120
// expect-errors: XDock goes on without
// A function that a new GNOME Shell no longer has costs the one feature that
// needs it. The dock is there with its icons, a click starts an app, the other
// features work, and the log says what is missing.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import * as AppMenu from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';

import {openBusClient} from '../checks@xdock.test/launcher-client.js';

const APP = 'xdock-popup-test-00.desktop';
const OTHER_APP = 'xdock-popup-test-01.desktop';

// Take a function away. Returns what gives it back.
function remove(object, name) {
    const own = Object.hasOwn(object, name);
    const original = object[name];
    object[name] = undefined;
    return () => {
        if (own)
            object[name] = original;
        else
            delete object[name];
    };
}

// The same for something that only has a getter in its class.
function hide(object, name) {
    Object.defineProperty(object, name, {value: undefined, configurable: true});
    return () => delete object[name];
}

const missing = () => {
    const [, bytes] = GLib.file_get_contents(`${GLib.getenv('HOME')}/shell.log`);
    return [...new TextDecoder().decode(bytes).matchAll(/XDock goes on without (.+?): \w*Error/g)]
        .map(([, name]) => name);
};

export async function run(t) {
    const {stateObj} = t.extension;
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    const {controls} = Main.overview._overview;
    const stockDash = controls.get_children().find(child => child instanceof Dash.Dash);
    const publisher = openBusClient();
    const {session} = Gio.DBus;
    let count = 0;

    notifications.set_boolean('show-banners', true);
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_boolean('show-trash', true);
    t.settings.set_boolean('isolate-locations', true);
    t.settings.set_boolean('isolate-workspaces', true);
    t.settings.set_string('dock-glass-mode', 'live');
    t.settings.set_enum('show-apps-action', 1);

    stateObj.disable();
    const stock = {
        zoom: OverviewControls.ControlsManager.prototype.animateToOverview,
        menu: AppMenu.AppMenu.prototype._updateFavoriteItem,
        activate: Shell.App.prototype.activate,
        tracker: Shell.WindowTracker.prototype.get_window_app,
    };
    stateObj.enable();
    const changed = (current, original) => Boolean(current) && current !== original;

    // What tells that a feature works. Each one is asked for while another is missing.
    const works = {
        'the smooth zoom of the overview': () =>
            changed(OverviewControls.ControlsManager.prototype.animateToOverview, stock.zoom),
        'its place in the overview': () => controls.dash === t.dock.dash && !stockDash.visible,
        'its words in the menus of apps': () =>
            changed(AppMenu.AppMenu.prototype._updateFavoriteItem, stock.menu),
        'its launcher': async () => {
            await t.click(...t.middle(t.dock.dash.showAppsButton));
            await t.wait(100);
            const {isOpen} = t.manager.appLauncher ?? {};
            if (isOpen) {
                await t.key(Clutter.KEY_Escape);
                await t.until(() => !t.launcher.isOpen, 'the launcher to close');
            } else {
                await t.until(() => Main.overview.visible && !Main.overview.animationInProgress,
                    'the overview in place of the launcher');
                t.equal(controls._stateAdjustment.value, OverviewControls.ControlsState.APP_GRID,
                    'the Apps button shows all apps');
                Main.overview.hide();
                await t.until(() => !Main.overview.visible, 'the overview to close');
            }
            return isOpen;
        },
        'counting notifications': async () => {
            const source = new MessageTray.Source({title: 'Check', iconName: 'dialog-information'});
            source.app = Shell.AppSystem.get_default().lookup_app(OTHER_APP);
            Main.messageTray.add(source);
            source.addNotification(new MessageTray.Notification({
                source, title: 'Check', body: '', urgency: MessageTray.Urgency.LOW,
            }));
            await t.wait(200);
            const shown = t.icon(OTHER_APP)._notificationBadge?._count === 1;
            source.destroy();
            return shown;
        },
        'counters and progress that apps send': async () => {
            publisher.emit_signal(null, '/com/canonical/unity/launcherentry/test',
                'com.canonical.Unity.LauncherEntry', 'Update',
                new GLib.Variant('(sa{sv})', [`application://${APP}`, {
                    count: new GLib.Variant('x', ++count),
                    'count-visible': new GLib.Variant('b', true),
                }]));
            publisher.flush_sync(null);
            await t.wait(200);
            return t.icon(APP)._notificationBadge?._count === count;
        },
        'marks for background apps': () => t.manager.backgroundApps._windowsId > 0,
        'trash and disks': () => t.dock.dash.getAppIcons().some(icon => icon.app.isTrash),
        'windows for trash and disks': () =>
            changed(Shell.WindowTracker.prototype.get_window_app, stock.tracker),
        'workspace isolation': () => changed(Shell.App.prototype.activate, stock.activate),
        'keyboard shortcuts': () => Main.wm._allowedKeybindings['launcher-shortcut'] > 0,
        'margins for desktop icons': () => Boolean(t.manager.desktopIconsUsableArea),
        'the blur behind the dock': () => t.dock.dash._background.get_effect('xdock-pill-glass') !== null,
        'its place in Ctrl+Alt+Tab': () =>
            Main.ctrlAltTabManager._items.some(({root}) => root === t.dock.dash),
    };

    const check = async (name, breakIt, along = []) => {
        const before = missing().length;
        stateObj.disable();
        const restore = breakIt();
        try {
            stateObj.enable();
            await t.until(() => t.dock?.opacity === 255 && t.icon(APP)?.mapped, 'a dock with icons');
            await t.wait(300);
            const broken = [];
            for (const [feature, ask] of Object.entries(works)) {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                if (!await ask())
                    broken.push(feature);
            }
            t.equal(broken.sort(), [...name, ...along].sort(), 'only this is missing');
            // The launcher is tried twice before XDock gives it up.
            t.equal([...new Set(missing().slice(before))], name, 'the log names it');
        } finally {
            restore();
        }

        // Each icon of the dock is still a button for its app.
        const {app} = t.icon(APP);
        let starts = 0;
        app.activate = () => starts++;
        app.open_new_window = () => starts++;
        await t.click(...t.middle(t.icon(APP)));
        delete app.activate;
        delete app.open_new_window;
        t.equal(starts, 1, 'a click starts an app');
    };

    const cases = [
        // Nothing is missing.
        [[], () => () => {}],
        ['the smooth zoom of the overview', () =>
            remove(OverviewControls.ControlsManager.prototype, 'animateFromOverview')],
        ['its place in the overview', () =>
            remove(WorkspacesView.WorkspacesView.prototype, '_getFirstFitAllWorkspaceBox')],
        ['its place in the overview', () =>
            remove(WorkspacesView.SecondaryMonitorDisplay.prototype, '_getWorkspacesBoxForState')],
        ['its words in the menus of apps', () =>
            remove(AppMenu.AppMenu.prototype, '_updateFavoriteItem')],
        ['its launcher', () => remove(Shell.AppUsage, 'get_default')],
        ['counting notifications', () => remove(Main.messageTray, 'getSources')],
        ['counters and progress that apps send', () => remove(session, 'own_name')],
        ['marks for background apps', () => remove(Gio, 'bus_watch_name')],
        ['trash and disks', () => remove(Shell.App.prototype, 'launch_action'),
            // Their windows need the icons.
            ['windows for trash and disks']],
        ['windows for trash and disks', () =>
            remove(Shell.WindowTracker.prototype, 'get_app_from_pid')],
        [['trash and disks', 'workspace isolation'], () => remove(Shell.App.prototype, 'activate'),
            ['windows for trash and disks']],
        ['keyboard shortcuts', () => remove(Clutter.Seat.prototype, 'get_keymap')],
        ['margins for desktop icons', () => remove(Main.extensionManager, 'connect')],
        ['the blur behind the dock', () => remove(Clutter.Actor.prototype, 'add_effect_with_name')],
        ['its place in Ctrl+Alt+Tab', () => remove(Main.ctrlAltTabManager, 'addGroup')],
    ];
    const failures = [];
    try {
        for (const [name, ...rest] of cases) {
            try {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                await check([name].flat(), ...rest);
            } catch (error) {
                failures.push(`${name}: ${error.message}`);
            }
        }
        t.equal(failures, [], 'every feature can be missing');

        // Without the overview's parts there is still a dock.
        stateObj.disable();
        const giveBack = hide(Main.overview._overview, 'controls');
        const logged = missing().length;
        try {
            stateObj.enable();
            await t.until(() => t.dock?.opacity === 255 && t.icon(APP)?.mapped,
                'a dock without the parts of the overview');
            t.check(missing().slice(logged).includes('the dash of the overview'), 'the log names them');
        } finally {
            stateObj.disable();
            giveBack();
            stateObj.enable();
        }
        await t.until(() => t.dock?.opacity === 255, 'a dock with them');

        // While the Shell starts XDock can keep the overview from opening. The
        // session has it again afterwards, also when a part of that is missing.
        const {layoutManager, sessionMode} = Main;
        const startup = {signalId: 'startup-complete'};
        GObject.signal_handlers_block_matched(layoutManager, startup);
        t.settings.set_boolean('disable-overview-on-startup', true);
        const start = async (breakIt, name, during) => {
            const before = missing().length;
            stateObj.disable();
            const restore = breakIt();
            layoutManager._startingUp = true;
            try {
                stateObj.enable();
                t.equal(sessionMode.hasOverview, during, `${name}: the overview at the start`);
            } finally {
                restore();
                layoutManager._startingUp = false;
            }
            layoutManager.emit('startup-complete');
            t.equal(sessionMode.hasOverview, true, `${name}: the overview after the start`);
            await t.until(() => t.dock?.opacity === 255 && t.dock.dash.opacity === 255 &&
                t.icon(APP)?.mapped, `${name}: a dock after the start`);
            t.equal(missing().slice(before), [name].filter(Boolean), `${name}: the log`);
        };
        try {
            await start(() => () => {}, '', false);
            await start(() => remove(WorkspacesView.WorkspacesView.prototype,
                '_getFirstFitAllWorkspaceBox'), 'its place in the overview', false);
            await start(() => remove(controls, '_stateAdjustment'), 'its start animation', true);
        } finally {
            GObject.signal_handlers_unblock_matched(layoutManager, startup);
        }
    } finally {
        notifications.set_boolean('show-banners', false);
        publisher.close_sync(null);
    }
}
