// monitors: 1
// timeout: 90
// Lock and unlock across 10 rounds, including monitor changes while locked.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createMonitorController, getDockActors, verifyDocks} from '../checks@xdock.test/monitors.js';

async function lockSession(t) {
    if (Main.screenShield?.lock)
        Main.screenShield.lock(false);
    else
        Main.sessionMode.pushMode('unlock-dialog');

    await t.until(
        () => Main.sessionMode.currentMode === 'unlock-dialog' &&
            t.extension.state === 2 &&
            getDockActors().length === 0,
        'lock screen to disable XDock',
        5000
    );
}

async function unlockSession(t, expectedMonitors, label) {
    if (Main.screenShield?.deactivate)
        Main.screenShield.deactivate(false);
    else
        Main.sessionMode.popMode('unlock-dialog');

    await t.until(
        () => Main.sessionMode.currentMode === 'user' && t.extension.state === 1,
        `unlock to re-enable XDock (${label})`,
        5000
    );
    await verifyDocks(t, expectedMonitors, label);
}

export async function run(t) {
    const monitors = createMonitorController(t);
    let extra = null;
    try {
        const initialFavorites = global.settings.get_strv('favorite-apps');
        t.settings.set_enum('show-apps-action', 1);
        await verifyDocks(t, [Main.layoutManager.primaryIndex], 'initial dock');
        const initialPinned = t.dock.dash.getAppIcons().map(icon => icon.app.get_id());

        for (let round = 1; round <= 10; round++) {
            // eslint-disable-next-line no-await-in-loop -- sequential lock rounds
            await lockSession(t);

            if (round === 3) {
                // Hot-plug a second monitor while locked.
                // eslint-disable-next-line no-await-in-loop -- ordered monitor change
                extra = await monitors.addVirtual();
            } else if (round === 5 && extra) {
                // Change primary display while locked.
                // eslint-disable-next-line no-await-in-loop -- ordered monitor change
                await monitors.setPrimary(extra.connector);
            } else if (round === 7 && extra) {
                // Unplug the second monitor while locked.
                // eslint-disable-next-line no-await-in-loop -- ordered monitor change
                await extra.remove();
                extra = null;
            }

            // eslint-disable-next-line no-await-in-loop -- sequential unlock
            await unlockSession(t, [Main.layoutManager.primaryIndex], `after lock round ${round}`);
        }

        // Pinned apps remain intact.
        t.equal(global.settings.get_strv('favorite-apps'), initialFavorites,
            'favorite-apps setting unchanged after 10 lock rounds');
        const finalPinned = t.dock.dash.getAppIcons().map(icon => icon.app.get_id());
        t.equal(finalPinned, initialPinned, 'dock pinned icons unchanged after 10 lock rounds');

        // Dock still tracks a running app after unlock.
        const icon = await t.until(() => t.icon('xdock-popup-test-00.desktop'), 'pinned icon after unlock');
        t.check(!icon.running, 'app not running before launch');
        const client = await t.window('xdock-popup-test-00', 'Post-lock window');
        try {
            await t.until(() => t.icon('xdock-popup-test-00.desktop')?.running,
                'running indicator after unlock');
        } finally {
            await client.close();
        }
        await t.until(() => !t.icon('xdock-popup-test-00.desktop')?.running,
            'running indicator clears after close');

        // Launcher still opens from the dock's Show Apps button and accepts search input.
        const [bx, by] = t.middle(t.dock.dash.showAppsButton);
        await t.click(bx, by);
        await t.until(() => t.launcher?.isOpen, 'launcher to open after unlock');
        await t.type('test 04');
        t.equal(t.launcher._entry.get_text(), 'test 04', 'launcher search receives input after unlock');
        await t.key(Clutter.KEY_Escape);
        await t.until(() => !t.launcher?.isOpen, 'launcher to close after Escape');
    } finally {
        if (Main.sessionMode.currentMode === 'unlock-dialog')
            Main.sessionMode.popMode('unlock-dialog');
        await monitors.destroy();
    }
}
