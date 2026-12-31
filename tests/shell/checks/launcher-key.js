// timeout: 45
// The key opens the launcher on a dock that is hidden, types into it at once,
// and closes it again.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {docks} = t.extension.stateObj;
    t.settings.set_boolean('dock-fixed', false);
    t.settings.set_boolean('intellihide', false);
    t.settings.set_strv('launcher-shortcut', ['<Super>Return']);
    await t.move(640, 200);
    await t.until(() => !docks.get(0).shown, 'the dock to hide');
    await t.wait(400);

    await t.key(Clutter.KEY_Return, Clutter.KEY_Super_L);
    await t.until(() => t.launcher.isOpen, 'the launcher');
    await t.type('popup');
    await t.until(() => t.launcher._entry.get_text() === 'popup', 'typing at once');
    await t.wait(700);
    t.equal(docks.get(0).shown, true, 'the dock comes along');
    const {box} = t.launcher._menu;
    const bottom = box.get_transformed_position()[1] + box.get_transformed_size()[1];
    t.check(bottom <= docks.get(0).y + 1, `the launcher ends above the dock: ${bottom}, ${docks.get(0).y}`);
    t.check(bottom >= docks.get(0).y - 40, `and right there: ${bottom}, ${docks.get(0).y}`);

    await t.key(Clutter.KEY_Return, Clutter.KEY_Super_L);
    await t.until(() => !t.launcher.isOpen, 'the launcher to close');
    await t.until(() => !docks.get(0).shown, 'the dock to go');
    t.check(!Main.overview.visible, 'no overview');

    // The numbers go when Super is released. The launcher still needs the dock.
    t.press(Clutter.KEY_Super_L);
    await t.until(() => docks.get(0).shown, 'the dock with its numbers');
    await t.key(Clutter.KEY_Return);
    await t.until(() => t.launcher.isOpen, 'the launcher while Super is held');
    t.release(Clutter.KEY_Super_L);
    await t.wait(900);
    t.equal([t.launcher.isOpen, docks.get(0).shown], [true, true], 'the dock stays under the launcher');
    await t.key(Clutter.KEY_Return, Clutter.KEY_Super_L);
    await t.until(() => !docks.get(0).shown, 'the dock to go with the launcher');
}
