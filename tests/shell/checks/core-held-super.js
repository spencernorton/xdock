// monitors: 2
// timeout: 45
// The numbers show while Super is held, on the dock where the pointer is, and
// letting go is then no tap on Super.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    const {docks} = t.extension.stateObj;
    t.settings.set_boolean('multi-monitor', true);
    t.settings.set_boolean('dock-fixed', false);
    t.settings.set_boolean('intellihide', false);
    await t.move(1900, 300);
    await t.until(() => docks.list().length === 2 && docks.list().every(dock => !dock.shown), 'two hidden docks');
    const numbers = index => t.manager.getDockByMonitor(index).dash.getAppIcons()
        .filter(icon => icon.overlayNumber >= 0).length;
    const {press, release} = t;

    press(Clutter.KEY_Super_L);
    await t.wait(300);
    t.equal([numbers(0), numbers(1)], [0, 0], 'nothing for a short press');
    await t.until(() => numbers(1) > 1, 'the numbers');
    t.equal([numbers(0), docks.get(0).shown], [0, false], 'only where the pointer is');
    await t.until(() => docks.get(1).shown, 'the dock with them');
    release(Clutter.KEY_Super_L);
    await t.until(() => !numbers(1), 'no numbers without Super');
    await t.until(() => !docks.get(1).shown, 'the dock to go');
    await t.wait(300);
    t.check(!Main.overview.visible, 'a look is no tap');

    await t.key(Clutter.KEY_Super_L);
    await t.until(() => Main.overview.visible, 'a tap opens the overview');
    Main.overview.hide();
    await t.until(() => !Main.overview.visible, 'the desktop again');

    // Another key or a button of the mouse means something else.
    press(Clutter.KEY_Shift_L);
    press(Clutter.KEY_Super_L);
    await t.wait(800);
    t.equal(numbers(1), 0, 'nothing for Shift and Super');
    release(Clutter.KEY_Super_L);
    release(Clutter.KEY_Shift_L);

    // The number still works while they show, and the lock screen ends all.
    press(Clutter.KEY_Super_L);
    await t.until(() => numbers(1) > 1, 'the numbers again');
    const acted = [];
    t.manager.getDockByMonitor(1)._activateApp = app => acted.push(app);
    await t.key(Clutter.KEY_2);
    await t.until(() => acted.length, 'the app');
    t.equal(acted, [1], 'the second one');
    t.extension.stateObj.disable();
    release(Clutter.KEY_Super_L);
    await t.wait(300);
    t.extension.stateObj.enable();
    await t.until(() => docks.list().length === 2, 'the docks after the lock');
    await t.wait(500);
    await t.key(Clutter.KEY_Super_L);
    await t.until(() => Main.overview.visible, 'a tap works after the lock');
    Main.overview.hide();

    t.settings.set_boolean('hotkeys-overlay', false);
    press(Clutter.KEY_Super_L);
    await t.wait(800);
    t.equal(numbers(1), 0, 'switched off');
    release(Clutter.KEY_Super_L);
}
