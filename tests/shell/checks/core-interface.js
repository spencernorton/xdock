// timeout: 45
// The interface for other add-ons, docs/interface.md, on one monitor.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UUID = 'xdock@spencercnorton.github.io';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const docks = Main.extensionManager.lookup(UUID)?.stateObj?.docks;
    t.equal(docks?.version, 1, 'the version');
    const only = () => docks.get(0);

    let frame = 0;
    const frames = [];
    const stageId = global.stage.connect('before-update', () => frame++);
    let last = null;
    const id = docks.connect('changed', source => {
        t.check(source === docks, 'the callback gets the interface');
        frames.push(frame);
        last = docks.list();
    });
    const settled = async () => {
        await t.wait(700);
        t.equal(new Set(frames).size, frames.length, 'at most one change for each frame');
    };

    // Shape.
    const list = docks.list();
    t.equal(list.length, 1, 'one dock');
    t.check(list !== docks.list() && Object.isFrozen(list) && Object.isFrozen(list[0]), 'fresh and frozen');
    t.equal(Object.keys(list[0]), ['monitor', 'side', 'x', 'y', 'width', 'height', 'shown', 'hides', 'actor'],
        'the fields');
    t.check(list[0].actor === t.dock && list[0].actor.name === 'xdockContainer', 'the actor');
    t.equal([docks.get(1), docks.show(1), docks.get(-1)], [null, false, null], 'no such monitor');
    let refused = 0;
    for (const args of [['moved', () => {}], ['changed']]) {
        try {
            docks.connect(...args);
        } catch {
            refused++;
        }
    }
    t.equal(refused, 2, 'wrong connections are refused');

    // The strip is where the dock is painted, on every side.
    const painted = () => {
        const {_box: box} = t.dock;
        return [...box.get_transformed_position(), ...box.get_transformed_size()].map(Math.round);
    };
    const strip = () => {
        const {x, y, width, height} = only();
        return [x, y, width, height].map(Math.round);
    };
    await t.move(640, 300);
    /* eslint-disable no-await-in-loop -- one after the other */
    for (const fixed of [true, false]) {
        t.settings.set_boolean('dock-fixed', fixed);
        for (const side of [0, 1, 3, 2]) {
            frames.length = 0;
            t.settings.set_enum('dock-position', side);
            await t.until(() => only()?.side === side && only().shown, `the dock on side ${side}`);
            await settled();
            await t.until(() => `${strip()}` === `${painted()}`,
                `the strip on side ${side}, fixed ${fixed}`);
            t.check(strip()[2] > 50 && strip()[3] > 50, 'the strip has a size');
            t.check(frames.length > 0 && last[0].side === side && last[0].x === only().x,
                'the change was reported');
        }
    }
    /* eslint-enable no-await-in-loop */

    // Shown and hidden.
    t.equal(only().hides, 'overlap', 'the hiding mode');
    const shownStrip = strip();
    t.settings.set_boolean('intellihide', false);
    t.equal(only().hides, 'always', 'the new hiding mode');
    await t.until(() => last[0].hides === 'always' && !last[0].shown, 'the hidden dock');
    await settled();
    t.equal(strip(), shownStrip, 'a hidden dock keeps its strip');
    t.equal([docks.show(0), docks.show(0)], [true, false], 'show() once');
    await t.until(() => last[0].shown, 'the shown dock');
    await settled();
    t.equal(painted(), shownStrip, 'it is painted in its strip');

    // Another icon makes it longer, with and without magnification.
    const shell = new Gio.Settings({schema_id: 'org.gnome.shell'});
    const pinned = shell.get_strv('favorite-apps');
    /* eslint-disable no-await-in-loop -- one after the other */
    for (const magnified of [false, true]) {
        t.settings.set_boolean('magnify-icons', magnified);
        t.settings.set_boolean('dock-fixed', true);
        await settled();
        await t.move(...t.middle(t.icon(pinned[0])));
        await t.wait(400);
        shell.set_strv('favorite-apps', [...pinned, 'xdock-popup-test-05.desktop']);
        await t.wait(900);
        await t.move(640, 300);
        await t.wait(900);
        t.equal(strip(), painted(), `the strip with one more icon, magnified ${magnified}`);
        t.check(strip()[2] > shownStrip[2] + 20, 'it is longer');
        shell.set_strv('favorite-apps', pinned);
        await t.wait(900);
        t.equal(strip(), painted(), `the strip without it, magnified ${magnified}`);
    }
    /* eslint-enable no-await-in-loop */
    t.settings.set_boolean('dock-fixed', false);
    await t.until(() => !last[0].shown, 'the dock to hide again');
    await t.wait(300);
    docks.show(0);
    await settled();

    // Magnification is not a change.
    t.settings.set_boolean('magnify-icons', true);
    const [x, y] = t.middle(t.icon('xdock-popup-test-00.desktop'));
    await t.move(x, y);
    await settled();
    frames.length = 0;
    for (let i = 0; i < 12; i++) {
        // eslint-disable-next-line no-await-in-loop -- ordered input
        await t.move(x + i * 8, y);
    }
    t.check(t.dock._box.width > shownStrip[2] + 10, 'the dock is magnified');
    t.equal(strip(), shownStrip, 'the strip is not');
    t.equal(frames, [], 'no change while the pointer moves over the icons');
    await t.move(640, 300);
    await t.until(() => !last[0].shown, 'the dock to leave with the pointer');
    await settled();
    t.equal(frames.length, 1, 'only the hiding was reported');
    t.settings.set_boolean('magnify-icons', false);

    // A callback that fails keeps nobody else from hearing.
    const failing = docks.connect('changed', () => {
        docks.disconnect(failing);
    });
    let more = 0;
    const second = docks.connect('changed', () => more++);
    docks.disconnect(second);
    await t.move(...t.middle(global.stage));
    t.settings.set_boolean('dock-fixed', true);
    await t.until(() => last[0].hides === 'never', 'the mode that never hides');
    await settled();
    t.equal(more, 0, 'a disconnected callback is not called');
    t.settings.set_boolean('dock-fixed', false);

    // Off and on, the interface is the same.
    Main.extensionManager.disableExtension(UUID);
    await t.until(() => last.length === 0, 'the docks to go');
    t.equal(docks.list(), [], 'no docks while XDock is off');
    t.equal([docks.get(0), docks.show(0)], [null, false], 'and none to show');
    Main.extensionManager.enableExtension(UUID);
    await t.until(() => last.length === 1, 'the docks to come back');
    t.check(Main.extensionManager.lookup(UUID).stateObj.docks === docks, 'the interface is the same');
    await settled();
    t.equal(strip(), shownStrip, 'the strip after that');

    docks.disconnect(id);
    global.stage.disconnect(stageId);
    t.check(Clutter.Actor.prototype.isPrototypeOf(only().actor), 'the new actor');
}
