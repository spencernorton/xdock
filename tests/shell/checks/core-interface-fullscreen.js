// timeout: 45
// show() brings the dock in over a full-screen window in every hiding mode,
// although the dock itself is told not to come there, and it leaves again.
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {docks} = t.extension.stateObj;
    t.settings.set_boolean('autohide-in-fullscreen', false);
    await t.move(640, 300);
    const client = await t.window('xdock-popup-test-00', 'A window');
    const {window} = client;
    const fullscreen = async on => {
        if (on)
            window.make_fullscreen();
        else
            window.unmake_fullscreen();
        await t.until(() => Main.layoutManager.monitors[0].inFullscreen === on, `full screen ${on}`);
        await t.wait(300);
    };
    const underPointer = (x, y) =>
        t.dock.contains(global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y));

    const modes = [
        ['never', true, true, true],
        ['overlap', false, true, true],
        ['overlap', false, false, true],
        ['always', false, true, false],
        ['never', false, false, false],
    ];
    /* eslint-disable no-await-in-loop -- one after the other */
    for (const [mode, fixed, autohide, intellihide] of modes) {
        const label = `${mode}, autohide ${autohide}`;
        t.settings.set_boolean('dock-fixed', fixed);
        t.settings.set_boolean('intellihide', intellihide);
        t.settings.set_boolean('autohide', autohide);
        await t.wait(500);
        await fullscreen(true);
        await t.until(() => !docks.get(0).shown, `${label}: the dock to hide`);
        t.equal(docks.get(0).hides, mode, label);

        const workArea = Main.layoutManager.getWorkAreaForMonitor(0).height;
        t.equal(docks.show(0), true, `${label}: show()`);
        t.equal(docks.show(0), false, `${label}: show() once`);
        await t.until(() => docks.get(0).shown, `${label}: the dock over the window`);
        await t.wait(400);
        const {x, y, width, height, actor} = docks.get(0);
        const {dash} = actor;
        t.equal([...dash.get_transformed_position(), ...dash.get_transformed_size()].map(Math.round),
            [x, y, width, height].map(Math.round), `${label}: painted in its strip`);
        t.check(actor.mapped && actor.inhibitsUnredirection, `${label}: composited`);
        const [iconX, iconY] = t.middle(t.icon('xdock-popup-test-01.desktop'));
        t.check(underPointer(iconX, iconY), `${label}: it takes the pointer`);

        await t.move(iconX, iconY);
        await t.wait(700);
        t.equal(docks.get(0).shown, true, `${label}: it stays under the pointer`);
        await t.move(iconX + 30, iconY);
        t.equal(docks.get(0).shown, true, `${label}: and when the pointer moves on it`);
        await t.move(640, 300);
        await t.until(() => !docks.get(0).shown, `${label}: the dock to leave`);
        await t.wait(500);
        t.check(!underPointer(iconX, iconY), `${label}: it is gone`);
        t.equal(Main.layoutManager.getWorkAreaForMonitor(0).height, workArea,
            `${label}: other windows keep their place`);

        // The pointer never came.
        t.equal(docks.show(0), true, `${label}: show() again`);
        await t.wait(400);
        await t.move(600, 300);
        await t.until(() => !docks.get(0).shown, `${label}: the dock to leave by itself`);

        // The window goes while the dock is there.
        t.equal(docks.show(0), true, `${label}: show() a third time`);
        await t.wait(100);
        await fullscreen(false);
        await t.move(620, 300);
        await t.wait(700);
        const overlaps = window.get_frame_rect().y + window.get_frame_rect().height > y;
        if (mode === 'never') {
            t.equal([docks.get(0).shown, dash.translation_y, actor.opacity], [true, 0, 255],
                `${label}: back for good`);
        } else {
            t.equal(docks.get(0).shown, mode === 'overlap' && !overlaps, `${label}: back to its rules`);
        }
    }
    /* eslint-enable no-await-in-loop */

    // A new mode is reported also when the dock stays hidden meanwhile.
    t.settings.set_boolean('autohide', true);
    await fullscreen(true);
    await t.move(640, 300);
    await t.until(() => !docks.get(0).shown, 'the dock to hide');
    await t.wait(400);
    const reported = [];
    const id = docks.connect('changed', () => reported.push([docks.get(0).hides, docks.get(0).shown]));
    t.settings.set_boolean('intellihide', true);
    await t.wait(400);
    docks.disconnect(id);
    t.equal(reported.at(-1), ['overlap', false], 'the new mode of a hidden dock');
    await client.close();
}
