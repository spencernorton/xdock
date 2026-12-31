// A dock that never hides can be stopped halfway while it leaves a full-screen
// window. It must not stay half hidden, or be reported as hidden, afterwards.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {docks} = t.extension.stateObj;
    t.settings.set_boolean('autohide-in-fullscreen', false);
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_double('animation-time', 1);
    await t.move(640, 300);
    const client = await t.window('xdock-popup-test-00', 'A window');
    client.window.make_fullscreen();
    await t.until(() => Main.layoutManager.monitors[0].inFullscreen, 'full screen');
    await t.until(() => !docks.get(0).shown, 'the dock to hide');

    t.equal(docks.show(0), true, 'show()');
    await t.wait(1300);
    await t.move(600, 300);
    await t.until(() => t.dock._triggers.leaving, 'the dock to leave');
    await t.wait(200);
    t.settings.set_boolean('dock-fixed', false);
    await t.wait(200);
    t.settings.set_boolean('dock-fixed', true);
    client.window.unmake_fullscreen();
    await t.until(() => !Main.layoutManager.monitors[0].inFullscreen, 'no full screen');
    await t.wait(1300);
    const {dash} = t.dock;
    t.equal([docks.get(0).shown, dash.translation_x, dash.translation_y], [true, 0, 0], 'back in its place');
    await client.close();
}
