// timeout: 45
// A new dock that belongs hidden is hidden from its first painted frame on.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const flashes = [];
    let newDocks = 0;
    const seen = new WeakSet(Main.uiGroup.get_children());
    const id = global.stage.connect('before-paint', () => {
        for (const dock of Main.uiGroup.get_children()) {
            if (dock.name !== 'xdockContainer')
                continue;
            if (!seen.has(dock)) {
                seen.add(dock);
                newDocks++;
            }
            if (dock.visible && dock.opacity > 0 && dock._slider?.slideX > 0)
                flashes.push(Number(dock._slider.slideX.toFixed(2)));
        }
    });
    const hidden = () => t.until(() => t.dock?.getDockState() === 0 && t.dock.opacity === 255,
        'the dock to hide');

    await t.move(640, 300);
    const client = await t.window('xdock-popup-test-00', 'A window');
    client.window.maximize();
    for (const intellihide of [false, true]) {
        t.settings.set_boolean('intellihide', intellihide);
        /* eslint-disable no-await-in-loop -- one after the other */
        await t.wait(500);
        await hidden();
        flashes.length = 0;
        const {uuid} = t.extension;
        Main.extensionManager.disableExtension(uuid);
        await t.until(() => !t.manager, 'XDock to go');
        await t.wait(100);
        Main.extensionManager.enableExtension(uuid);
        await t.wait(800);
        await hidden();
        t.equal(flashes, [], `no flash after an unlock, intellihide ${intellihide}`);
        t.manager._toggle();
        await t.wait(800);
        await hidden();
        t.equal(flashes, [], `no flash after a rebuild, intellihide ${intellihide}`);
        /* eslint-enable no-await-in-loop */
    }
    t.equal(newDocks, 4, 'every dock was seen');
    global.stage.disconnect(id);
    await client.close();
}
