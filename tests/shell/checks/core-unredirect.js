// timeout: 45
// monitors: 2
// The dock stops the direct path of a window to the screen only while it is
// shown over a window that covers its monitor, and always gives it back.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const [HIDDEN, SHOWN] = [0, 2];

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {compositor} = global;
    const {disable_unredirect: disable, enable_unredirect: enable} = compositor;
    let held = 0, most = 0;
    // The Shell asks for its own menus and dialogs too.
    const byDock = () => /docking\.js/.test(new Error().stack);
    compositor.disable_unredirect = () => {
        held += byDock() ? 1 : 0;
        most = Math.max(most, held);
        disable.call(compositor);
    };
    compositor.enable_unredirect = () => {
        held -= byDock() ? 1 : 0;
        enable.call(compositor);
    };
    const dockOn = index => t.manager.getDockByMonitor(index);
    const state = (index, value, message) =>
        t.until(() => dockOn(index)?.getDockState() === value, message);
    const reveal = async index => {
        const {x, y, width, height} = Main.layoutManager.monitors[index];
        await t.move(x + width / 2, y + height - 2);
        dockOn(index)._triggers._onPressureSensed();
        await state(index, SHOWN, `the dock on monitor ${index}`);
        await t.wait(200);
    };
    const leave = async index => {
        const {x, y} = Main.layoutManager.monitors[index];
        await t.move(x + 300, y + 200);
        await state(index, HIDDEN, `the dock on monitor ${index} to leave`);
        await t.wait(100);
    };

    t.settings.set_boolean('intellihide', false);
    t.settings.set_boolean('multi-monitor', true);
    await t.until(() => dockOn(1), 'two docks');
    await t.move(300, 200);
    await state(0, HIDDEN, 'the first dock to hide');
    await state(1, HIDDEN, 'the second dock to hide');
    const client = await t.window('xdock-popup-test-00', 'A window');
    const {window} = client;

    most = 0;
    await reveal(0);
    t.equal(held, 0, 'nothing over an ordinary window');
    await leave(0);
    // It used to be asked for during every slide of a dock with this mode.
    t.settings.set_boolean('intellihide', true);
    await t.wait(300);
    t.settings.set_boolean('intellihide', false);
    await state(0, HIDDEN, 'the dock to hide again');
    t.equal(most, 0, 'nothing during a slide either');

    window.move_to_monitor(0);
    window.make_fullscreen();
    await t.until(() => Main.layoutManager.monitors[0].inFullscreen, 'full screen');
    await t.wait(300);
    t.equal(held, 0, 'nothing for a hidden dock');
    await reveal(1);
    t.equal(held, 0, 'nothing for a dock on another monitor');
    await leave(1);
    await reveal(0);
    t.equal(held, 1, 'the dock over the full-screen window is composited');

    // Every way out gives it back.
    window.unmake_fullscreen();
    await t.until(() => held === 0, 'the window to leave full screen');
    window.make_fullscreen();
    await t.wait(300);
    await leave(0);
    t.equal(held, 0, 'the hidden dock gives it back');
    await reveal(0);
    t.manager._toggle();
    await t.move(300, 200);
    await t.wait(600);
    await state(0, HIDDEN, 'the new dock to hide');
    t.equal(held, 0, 'rebuilt docks give it back');
    await reveal(0);
    t.equal(held, 1, 'one request');
    const {uuid} = t.extension;
    Main.extensionManager.disableExtension(uuid);
    await t.until(() => !t.manager, 'XDock to go');
    t.equal(held, 0, 'XDock gives it back when it is turned off');
    Main.extensionManager.enableExtension(uuid);
    await t.until(() => t.dock?.getDockState() === HIDDEN, 'the dock again');

    // A maximized window covers a monitor without a panel as well.
    window.unmake_fullscreen();
    window.move_to_monitor(1);
    window.maximize();
    await t.until(() => {
        const {width, height} = window.get_buffer_rect();
        return width === 1280 && height === 800;
    }, 'the maximized window');
    await t.wait(300);
    await reveal(1);
    t.equal(held, 1, 'the dock over the covering window is composited');
    await leave(1);
    t.equal(held, 0, 'and gives it back');
    await client.close();
}
