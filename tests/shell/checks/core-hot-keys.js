// monitors: 2
// timeout: 45
// Super and a number acts on the dock where the pointer is, and Shell's own
// shortcuts with the same keys keep out until XDock's are switched off.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    const acted = [];
    const {_switchToApplication: switchToApplication} = Main.wm;
    Main.wm._switchToApplication = () => acted.push('Shell');
    try {
        t.settings.set_boolean('multi-monitor', true);
        t.settings.set_boolean('hot-keys', true);
        await t.until(() => t.manager.getDockByMonitor(1)?.getDockState() === 2, 'two docks');
        await t.wait(500);
        for (const index of [0, 1])
            t.manager.getDockByMonitor(index)._activateApp = app => acted.push([index, app]);

        for (const [index, x] of [[1, 1900], [0, 600]]) {
            // eslint-disable-next-line no-await-in-loop -- ordered input
            await t.move(x, 300);
            for (let number = 1; number <= 9; number++) {
                // eslint-disable-next-line no-await-in-loop -- ordered input
                await t.key(Clutter[`KEY_${number}`], Clutter.KEY_Super_L);
                // eslint-disable-next-line no-await-in-loop -- ordered input
                await t.until(() => acted.length, `hot key ${number}`);
                t.equal(acted.splice(0), [[index, number - 1]], `who acts on hot key ${number}`);
            }
        }

        t.settings.set_boolean('hot-keys', false);
        await t.wait(200);
        await t.key(Clutter.KEY_1, Clutter.KEY_Super_L);
        await t.until(() => acted.length, 'the shortcut of Shell');
        t.equal(acted.splice(0), ['Shell'], 'who acts when the hot keys are off');
    } finally {
        Main.wm._switchToApplication = switchToApplication;
    }
}
