// timeout: 45
// monitors: 3
// A dock that is shown while a window starts or stops covering its monitor asks
// for compositing, or gives it back, at that moment. The other monitors than
// the first have no panel, so a maximized window covers them.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const [HIDDEN, SHOWN] = [0, 2];

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {compositor} = global;
    const {disable_unredirect: disable, enable_unredirect: enable} = compositor;
    let held = 0;
    // The Shell asks for its own menus and dialogs too.
    const byDock = () => /docking\.js/.test(new Error().stack);
    compositor.disable_unredirect = () => {
        held += byDock() ? 1 : 0;
        disable.call(compositor);
    };
    compositor.enable_unredirect = () => {
        held -= byDock() ? 1 : 0;
        enable.call(compositor);
    };
    const dockOn = index => t.manager.getDockByMonitor(index);
    const reveal = async index => {
        const {x, y, width, height} = Main.layoutManager.monitors[index];
        await t.move(x + width / 2, y + height - 2);
        dockOn(index)._triggers._onPressureSensed();
        await t.until(() => dockOn(index).getDockState() === SHOWN && dockOn(index)._box.hover,
            `the dock on monitor ${index} under the pointer`);
    };

    t.settings.set_boolean('intellihide', false);
    t.settings.set_boolean('multi-monitor', true);
    await t.until(() => t.manager.docks.length === 3, 'three docks');
    await t.move(300, 200);
    await t.until(() => t.manager.docks.every(dock => dock.getDockState() === HIDDEN),
        'the docks to hide');

    const client = await t.window('xdock-popup-test-00', 'A window');
    const {window} = client;
    await t.until(() => window.get_frame_rect().width > 0, 'the size of the window');
    window.move_to_monitor(1);
    await t.until(() => window.get_monitor() === 1, 'the window on the second monitor');
    await reveal(1);
    t.equal(held, 0, 'nothing over an ordinary window');

    window.maximize();
    await t.until(() => held === 1, 'compositing after the window was maximized');
    window.unmaximize();
    await t.until(() => held === 0, 'the direct path after the window was restored');

    // Between monitors of the same size a window keeps its own.
    window.maximize();
    await t.until(() => held === 1, 'compositing again');
    window.move_to_monitor(2);
    await t.until(() => held === 0, 'the direct path after the window went to another monitor');
    window.move_to_monitor(1);
    await t.until(() => held === 1, 'compositing after it came back');
    window.unmaximize();
    await t.until(() => held === 0, 'the direct path in the end');
    t.equal(dockOn(1).getDockState(), SHOWN, 'the dock was shown all the time');

    // A window under way costs nothing.
    await t.until(() => window.get_frame_rect().width < 1280, 'the restored window');
    await t.wait(300);
    const {manager} = t;
    const update = manager._updateUnredirect;
    let updates = 0;
    manager._updateUnredirect = function () {
        updates++;
        update.call(this);
    };
    const {x, y} = window.get_frame_rect();
    for (let i = 1; i <= 20; i++) {
        window.move_frame(true, x + i, y);
        // eslint-disable-next-line no-await-in-loop -- one after the other
        await t.wait(20);
    }
    t.equal(window.get_frame_rect().x, x + 20, 'the window moved');
    t.equal(updates, 0, 'evaluations while the window moved');
    delete manager._updateUnredirect;
    await client.close();
}
