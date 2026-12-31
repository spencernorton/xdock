// timeout: 60
// Default clicks and wheel over a dock icon: start, focus, cycle through
// windows, shift-click minimise, middle-click new window, and default scroll.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const APP_A = 'xdock-popup-test-00';
const APP_A_ID = `${APP_A}.desktop`;
const APP_B = 'xdock-popup-test-01';

const now = () => GLib.get_monotonic_time();

async function openReadyWindow(t, appId, title, clients) {
    const client = await t.window(appId, title);
    clients.push(client);
    await t.until(() => client.window.get_compositor_private()?.mapped &&
        client.window.get_frame_rect().width > 0, `${title} mapped`);
    return client;
}

export async function run(t) {
    const seat = global.stage.get_context().get_backend().get_default_seat();
    const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    const clients = [];
    let origActivate = null;
    let origOpenNewWindow = null;
    let appA = null;

    try {
        // Keep the dock visible so clicks always land on the icon.
        t.settings.set_boolean('dock-fixed', true);
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');

        t.equal(t.settings.get_string('click-action'), 'cycle-windows', 'default click-action');
        t.equal(t.settings.get_string('shift-click-action'), 'minimize', 'default shift-click-action');
        t.equal(t.settings.get_string('middle-click-action'), 'launch', 'default middle-click-action');
        t.equal(t.settings.get_string('scroll-action'), 'do-nothing', 'default scroll-action');

        const iconA = await t.until(() => t.icon(APP_A_ID), 'pinned app A icon');
        appA = iconA.app;

        // 1. Primary click on an unrunning icon starts the app.
        let starts = 0;
        origActivate = appA.activate;
        appA.activate = () => {
            starts++;
        };
        await t.click(...t.middle(iconA));
        await t.until(() => starts === 1, 'primary click to start unrunning app');
        appA.activate = origActivate;
        origActivate = null;

        // Open two windows for app A and one for app B (taking focus away from A).
        const wA1 = await openReadyWindow(t, APP_A, 'Click A1', clients);
        const wA2 = await openReadyWindow(t, APP_A, 'Click A2', clients);
        const wB = await openReadyWindow(t, APP_B, 'Click B', clients);
        await t.until(() => iconA.running && iconA.windowsCount === 2, 'app A has two windows');

        Main.activateWindow(wB.window, global.display.get_current_time_roundtrip());
        await t.until(() => global.display.focus_window === wB.window && !iconA.focused,
            'app B focused');

        // 2. Primary click on an unfocused running app focuses one of its windows.
        await t.click(...t.middle(iconA));
        await t.until(() => iconA.focused &&
            (global.display.focus_window === wA1.window ||
                global.display.focus_window === wA2.window),
        'primary click to focus app A');
        const firstFocused = global.display.focus_window;
        const otherWindow = firstFocused === wA1.window ? wA2.window : wA1.window;

        // 3. Primary click again cycles to the other window, and back on the next click.
        await t.click(...t.middle(iconA));
        await t.until(() => global.display.focus_window === otherWindow,
            'second click to cycle to the other window');
        await t.click(...t.middle(iconA));
        await t.until(() => global.display.focus_window === firstFocused,
            'third click to cycle back to the first window');

        // 4. Wheel over the icon follows default scroll-action (do-nothing).
        const wsBefore = global.workspace_manager.get_active_workspace_index();
        const focusedBeforeScroll = global.display.focus_window;
        await t.move(...t.middle(iconA));
        await t.scroll(-1);
        await t.scroll(1);
        await t.wait(250);
        t.check(global.display.focus_window === focusedBeforeScroll,
            'default wheel scroll must not change focused window');
        t.equal(global.workspace_manager.get_active_workspace_index(), wsBefore,
            'default wheel scroll must not switch workspace');

        // 5. Middle-click opens a new window.
        let newWindows = 0;
        origOpenNewWindow = appA.open_new_window;
        appA.open_new_window = () => {
            newWindows++;
        };
        await t.click(...t.middle(iconA), Clutter.BUTTON_MIDDLE);
        await t.until(() => newWindows === 1, 'middle-click to open a new window');
        appA.open_new_window = origOpenNewWindow;
        origOpenNewWindow = null;

        // 6. Shift-click minimises the focused window.
        const toMinimize = global.display.focus_window;
        t.check(toMinimize === wA1.window || toMinimize === wA2.window,
            'app A window focused before shift-click');
        keyboard.notify_keyval(now(), Clutter.KEY_Shift_L, Clutter.KeyState.PRESSED);
        try {
            await t.wait(40);
            await t.click(...t.middle(iconA), Clutter.BUTTON_PRIMARY);
        } finally {
            keyboard.notify_keyval(now(), Clutter.KEY_Shift_L, Clutter.KeyState.RELEASED);
        }
        await t.until(() => toMinimize.minimized, 'shift-click to minimise focused window');
    } finally {
        if (appA && origActivate)
            appA.activate = origActivate;
        if (appA && origOpenNewWindow)
            appA.open_new_window = origOpenNewWindow;
        while (clients.length) {
            const client = clients.pop();
            // eslint-disable-next-line no-await-in-loop -- sequential cleanup
            await client.close().catch(() => {});
        }
        keyboard.run_dispose();
    }
}
