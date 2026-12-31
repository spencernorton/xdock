// timeout: 45
// Three keys make one choice: never, on overlap, or always.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const [HIDDEN, SHOWN] = [0, 2];

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const set = (fixed, autohide, intellihide) => {
        t.settings.set_boolean('dock-fixed', fixed);
        t.settings.set_boolean('intellihide', intellihide);
        t.settings.set_boolean('autohide', autohide);
    };
    const state = (value, message) =>
        t.until(() => t.dock.getDockState() === value, message);
    const look = async message => {
        await t.until(() => window.get_frame_rect().height ===
            Main.layoutManager.getWorkAreaForMonitor(0).height, `${message}: the window to fit`);
        const {dock} = t;
        const {x, y, width, height} = Main.layoutManager.getWorkAreaForMonitor(0);
        return {
            workArea: [x, y, width, height],
            strip: [...dock._box.get_transformed_position(), ...dock._box.get_transformed_size()],
            state: dock.getDockState(),
            fixed: dock.has_style_class_name('fixed'),
            autohide: dock.has_style_class_name('autohide'),
        };
    };
    await t.move(640, 300);
    const client = await t.window('xdock-popup-test-00', 'A window');
    const {window} = client;
    await t.until(() => window.get_frame_rect().width > 0, 'the window to have a size');
    window.maximize();

    set(true, true, true);
    await state(SHOWN, 'the dock that never hides');
    await t.wait(400);
    const never = await look('never');
    t.check(never.workArea[3] < 760 && never.fixed, 'a dock that never hides reserves its strip');

    // All three off behaves just the same, whichever key went last.
    for (const last of ['autohide', 'intellihide', 'dock-fixed']) {
        set(last === 'dock-fixed', last === 'autohide', last === 'intellihide');
        // eslint-disable-next-line no-await-in-loop -- one after the other
        await t.wait(500);
        t.settings.set_boolean(last, false);
        // eslint-disable-next-line no-await-in-loop -- one after the other
        await t.wait(700);
        // eslint-disable-next-line no-await-in-loop -- one after the other
        t.equal(await look(last), never, `all off, ${last} last`);
    }

    // Always, and on overlap.
    set(false, true, false);
    await state(HIDDEN, 'the dock that always hides');
    t.equal(t.dock.has_style_class_name('fixed'), false, 'it does not count as fixed');
    // The edge brings it back again after a time in which it never hid, and a
    // drag leaves the dock listening to the pointer.
    t.check(t.dock._triggers._barrier || t.dock._triggers.dwellSignalId, 'the edge is watched');
    t.dock._onDragStart();
    t.dock._onDragEnd();
    t.equal(t.dock._ignoreHover, false, 'hover counts after a drag');
    set(false, true, true);
    await t.wait(300);
    await state(HIDDEN, 'the dock under a window');

    // Without autohide no edge brings it back, but the end of the overlap does.
    set(false, false, true);
    await t.wait(300);
    await state(HIDDEN, 'the dock under a window, without autohide');
    window.unmaximize();
    window.move_resize_frame(true, 100, 100, 500, 300);
    await state(SHOWN, 'the dock after the overlap');
    window.maximize();
    await state(HIDDEN, 'the dock under the window again');

    // Never keeps the other two keys on. Its strip is reserved, so desktop
    // icons need no margin of their own.
    const {desktopIconsUsableArea} = t.manager;
    set(false, true, true);
    await t.wait(300);
    t.check(desktopIconsUsableArea._margins[0]?.bottom > 0, 'a margin for the dock on overlap');
    set(true, true, true);
    await t.wait(300);
    t.equal(desktopIconsUsableArea._margins, {}, 'no margin for the dock that never hides');
    set(false, true, true);
    await t.wait(300);
    t.check(desktopIconsUsableArea._margins[0]?.bottom > 0, 'the margin is back');

    const modes = [];
    for (let i = 0; i < 8; i++) {
        set(...[4, 2, 1].map(bit => Boolean(i & bit)));
        modes.push(t.manager.settings.hideMode);
    }
    t.equal(modes, ['never', 'overlap', 'always', 'overlap', 'never', 'never', 'never', 'never'],
        'the order in which the keys are read');
    await client.close();
}
