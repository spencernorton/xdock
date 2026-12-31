// timeout: 60
// Window previews open, close cleanly, and activate the chosen window.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const APP = 'xdock-popup-test-00';
const APP_ID = `${APP}.desktop`;

async function openReadyWindow(t, title, clients) {
    const client = await t.window(APP, title);
    clients.push(client);
    await t.until(() => client.window.get_compositor_private()?.mapped &&
        client.window.get_frame_rect().width > 0, `${title} mapped`);
    return client;
}

export async function run(t) {
    const clients = [];

    try {
        t.settings.set_boolean('dock-fixed', true);
        t.settings.set_string('click-action', 'previews');
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');

        const w1 = await openReadyWindow(t, 'Preview One', clients);
        const w2 = await openReadyWindow(t, 'Preview Two', clients);
        const icon = await t.until(() => t.icon(APP_ID), 'app icon');
        await t.until(() => icon.running && icon.windowsCount === 2, 'two running windows');

        Main.activateWindow(w2.window, global.display.get_current_time_roundtrip());
        await t.until(() => global.display.focus_window === w2.window, 'window two focused');

        // 1. Clicking the icon opens the window preview popup with both windows.
        await t.click(...t.middle(icon));
        await t.until(() => icon._previewMenu?.isOpen &&
            icon._previewMenu._previewBox?._getMenuItems().length === 2,
        'window preview menu to open with two items');

        // 2. Pressing Escape closes the preview popup without changing focus.
        await t.key(Clutter.KEY_Escape);
        await t.until(() => !icon._previewMenu.isOpen, 'preview menu to close on Escape');
        t.check(global.display.focus_window === w2.window, 'focus unchanged after Escape');

        // 3. Re-opening and clicking window one's preview activates window one and closes the popup.
        await t.click(...t.middle(icon));
        await t.until(() => icon._previewMenu?.isOpen &&
            icon._previewMenu._previewBox?._getMenuItems().length === 2,
        'window preview menu to re-open');
        const items = icon._previewMenu._previewBox._getMenuItems();
        const item1 = items.find(item => item._window === w1.window);
        t.check(Boolean(item1), 'preview item for window one must exist');
        await t.until(() => item1.get_transformed_size()[0] > 10, 'preview item allocated');

        await t.click(...t.middle(item1));
        await t.until(() => !icon._previewMenu.isOpen, 'preview menu to close on activation');
        await t.until(() => global.display.focus_window === w1.window,
            'clicking preview item to activate window one');
    } finally {
        while (clients.length) {
            const client = clients.pop();
            // eslint-disable-next-line no-await-in-loop -- sequential cleanup
            await client.close().catch(() => {});
        }
    }
}
