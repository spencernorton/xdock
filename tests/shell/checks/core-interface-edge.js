// timeout: 45
// A dock that show() brought in leaves when the pointer is out of its strip,
// also when the pointer went out along the edge of the screen. A push against
// the edge is different: there the whole edge keeps the dock.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {docks} = t.extension.stateObj;
    t.settings.set_boolean('autohide-in-fullscreen', false);
    await t.move(640, 300);
    const client = await t.window('xdock-popup-test-00', 'A window');
    client.window.make_fullscreen();
    await t.until(() => Main.layoutManager.monitors[0].inFullscreen, 'full screen');

    const {width: right, height: bottom} = Main.layoutManager.monitors[0];
    // [side, a place on the edge outside the strip]
    const sides = [[2, [40, bottom - 1]], [1, [right - 1, 60]], [3, [0, 60]]];
    // [dock-fixed, autohide, intellihide]
    const modes = [[true, true, true], [false, true, true], [false, false, true], [false, true, false]];
    /* eslint-disable no-await-in-loop -- one after the other */
    for (const [side, outside] of sides) {
        t.settings.set_enum('dock-position', side);
        for (const [fixed, autohide, intellihide] of modes) {
            const label = `side ${side}, ${fixed ? 'fixed' : `autohide ${autohide}, intellihide ${intellihide}`}`;
            t.settings.set_boolean('dock-fixed', fixed);
            t.settings.set_boolean('autohide', autohide);
            t.settings.set_boolean('intellihide', intellihide);
            await t.move(640, 300);
            await t.until(() => docks.get(0)?.side === side && docks.get(0).shown === false &&
                t.dock.opacity === 255, `${label}: the dock to hide`);
            await t.wait(400);

            t.equal(docks.show(0), true, `${label}: show()`);
            await t.until(() => docks.get(0).shown && docks.get(0).width > 0, `${label}: the dock`);
            await t.wait(400);
            const {x, y, width, height} = docks.get(0);
            t.check(outside[0] < x || outside[0] > x + width || outside[1] < y || outside[1] > y + height,
                `${label}: the place is outside the strip`);
            await t.move(x + width / 2, y + height / 2);
            await t.move(x + width / 2 + 5, y + height / 2);
            await t.wait(400);
            t.equal(docks.get(0).shown, true, `${label}: it stays under the pointer`);
            await t.move(...outside);
            await t.until(() => !docks.get(0).shown, `${label}: the dock to leave along the edge`);
            await t.wait(400);

            // The pointer never was on the dock.
            t.equal(docks.show(0), true, `${label}: show() again`);
            await t.until(() => docks.get(0).shown, `${label}: the dock again`);
            await t.move(outside[0] + (side === 2 ? 5 : 0), outside[1] + (side === 2 ? 0 : 5));
            await t.until(() => !docks.get(0).shown, `${label}: the dock to leave by itself`);
            await t.until(() => !t.dock._triggers.leaving && !t.dock._slider.isSliding,
                `${label}: the end of the slide`);
        }
    }
    /* eslint-enable no-await-in-loop */

    t.settings.set_boolean('intellihide', false);
    t.settings.set_enum('dock-position', 2);
    await t.move(640, 300);
    await t.until(() => docks.get(0)?.side === 2 && !docks.get(0).shown && t.dock.opacity === 255,
        'the dock at the bottom');
    await t.move(40, bottom - 1);
    t.dock._triggers._onPressureSensed();
    await t.until(() => docks.get(0).shown, 'the dock after a push against the edge');
    await t.move(60, bottom - 1);
    await t.wait(400);
    t.equal(docks.get(0).shown, true, 'the edge keeps it');
    await t.move(60, 300);
    await t.until(() => !docks.get(0).shown, 'it leaves with the edge');
    await client.close();
}
