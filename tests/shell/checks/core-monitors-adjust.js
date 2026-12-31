// monitors: 1
// timeout: 120
// expect-errors: adjusting fault
// A change of the monitors adjusts the docks. The dock of a monitor that stays
// is the same actor, in the right place and opaque, it still hides and comes
// back at the edge, and windows still avoid it.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createMonitorController, getDockActors, verifyDocks} from '../checks@xdock.test/monitors.js';

const same = (docks, expected) => docks.length === expected.length &&
    docks.every((dock, i) => dock === expected[i]);

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const monitors = createMonitorController(t);
    const seat = global.stage.get_context().get_backend().get_default_seat();
    const mouse = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const {controls} = Main.overview._overview;
    const stockDash = controls.get_children().find(child => child instanceof Dash.Dash);
    const {docks: api} = t.extension.stateObj;
    const index = connector => monitors.indexForConnector(connector);

    // The docks are on these connectors, the main one first.
    const placed = async (connectors, label) => {
        await verifyDocks(t, connectors.map(index), label);
        await t.wait(300);
        const {docks} = t.manager;
        t.equal(docks.map(dock => dock.monitorIndex), connectors.map(index), `${label}: monitors`);
        for (const {monitor, x, y, width, height, actor} of api.list()) {
            const screen = Main.layoutManager.monitors[monitor];
            t.equal([Math.round(x + width / 2), y + height],
                [screen.x + screen.width / 2, screen.y + screen.height], `${label}: strip on ${monitor}`);
            t.equal(actor.opacity, 255, `${label}: opaque`);
            const icon = actor.dash.getAppIcons()[0];
            const [iconX, iconY] = t.middle(icon);
            t.check(iconX > x && iconX < x + width && iconY > y && iconY < y + height,
                `${label}: icons on ${monitor}`);
            t.equal(icon.monitorIndex, monitor, `${label}: the monitor of the icons`);
        }
        t.equal(docks.map(dock => dock.isMain), docks.map((_dock, i) => i === 0), `${label}: main dock`);
        t.equal(Main.ctrlAltTabManager._items.filter(({root}) =>
            getDockActors().some(dock => dock.dash === root)).length, 1, `${label}: once in Ctrl+Alt+Tab`);
        t.check(controls.dash === t.dock.dash, `${label}: the overview uses the main dock`);
        t.check(!stockDash.visible, `${label}: the stock dash is hidden`);
    };

    // Each dock hides, and only the one whose edge the pointer pushes comes.
    const hides = async label => {
        await t.move(Main.layoutManager.primaryMonitor.x + 200, 200);
        t.settings.set_boolean('intellihide', false);
        await t.until(() => t.manager.docks.every(dock => dock.getDockState() === 0), `${label}: hidden`);
        for (const dock of t.manager.docks) {
            const screen = Main.layoutManager.monitors[dock.monitorIndex];
            const [x, y] = [screen.x + screen.width / 2, screen.y + screen.height];
            /* eslint-disable no-await-in-loop -- one after the other */
            await t.move(x, y - 100);
            for (let i = 0; i < 40 && !dock.isShown; i++) {
                mouse.notify_relative_motion(GLib.get_monotonic_time(), 0, 20);
                await t.wait(20);
            }
            t.equal(t.manager.docks.filter(({isShown}) => isShown).map(({monitorIndex}) => monitorIndex),
                [dock.monitorIndex], `${label}: pushed out`);
            await t.move(x, y - 400);
            await t.until(() => dock.getDockState() === 0, `${label}: hidden again`);
            /* eslint-enable no-await-in-loop */
        }
        t.settings.set_boolean('intellihide', true);
        await t.until(() => t.manager.docks.every(dock => dock.getDockState() === 2), `${label}: shown`);
    };

    try {
        const [first] = await monitors.connectorsByIndex();
        await placed([first], 'one monitor');
        const a = t.dock;
        const only = label => t.check(same(t.manager.docks, [a]), `${label}: the same dock`);

        // One dock, which follows the main monitor.
        const second = await monitors.addVirtual({width: 1920, height: 1080});
        await placed([first], 'a monitor more');
        only('a monitor more');
        await monitors.setPrimary(second.connector);
        await placed([second.connector], 'the other one is the main monitor');
        only('the other one is the main monitor');
        await hides('on the other monitor');

        const {window, close} = await t.window('xdock-popup-test-00', 'A window');
        await t.until(() => window.get_frame_rect().width > 0, 'the window');
        t.settings.set_boolean('dock-fixed', true);
        window.move_to_monitor(index(second.connector));
        window.maximize();
        const avoided = label => t.until(() => {
            const {monitor, y} = api.list()[0];
            const frame = window.get_frame_rect();
            return window.get_monitor() === monitor && frame.y + frame.height <= y && frame.height > 300;
        }, `${label}: the window ends above the dock`);
        await avoided('on the other monitor');
        await monitors.setPrimary(second.connector, {scale: 1.25});
        await placed([second.connector], 'scaled');
        await avoided('scaled');
        only('scaled');
        await monitors.setPrimary(first, {transform: 1});
        t.equal(Main.layoutManager.primaryMonitor.width, 800, 'turned: another resolution');
        await placed([first], 'turned');
        window.move_to_monitor(index(first));
        await avoided('turned');
        only('turned');
        await monitors.setPrimary(second.connector);
        await placed([second.connector], 'back on the other monitor');
        only('back on the other monitor');
        await close();
        t.settings.set_boolean('dock-fixed', false);

        // A dock on every monitor.
        t.settings.set_boolean('multi-monitor', true);
        await placed([second.connector, first], 'all monitors');
        const [, b] = t.manager.docks;
        t.check(same(t.manager.docks, [a, b]), 'all monitors: the first dock stays');
        const third = await monitors.addVirtual();
        await placed([second.connector, first, third.connector], 'three monitors');
        const [, , c] = t.manager.docks;
        t.check(same(t.manager.docks, [a, b, c]), 'three monitors: both docks stay');
        await monitors.setPrimary(third.connector);
        await placed([third.connector, first, second.connector], 'another main monitor');
        t.check(same(t.manager.docks, [c, b, a]), 'another main monitor: every dock stays');
        await hides('three monitors');

        // The one in the middle goes, and the numbers change.
        await second.remove();
        await placed([third.connector, first], 'one monitor less');
        t.check(same(t.manager.docks, [c, b]), 'one monitor less: the others stay');
        await hides('one monitor less');
        await third.remove();
        await placed([first], 'the main monitor goes');
        t.check(same(t.manager.docks, [b]), 'the main monitor goes: the other dock stays');

        // It comes back, and leaves again with the setting.
        const back = await monitors.addVirtual();
        await placed([first, back.connector], 'a monitor comes back');
        t.check(t.dock === b, 'a monitor comes back: the dock stays');
        t.settings.set_boolean('multi-monitor', false);
        await placed([first], 'one dock again');
        t.check(same(t.manager.docks, [b]), 'one dock again: the main dock stays');
        t.settings.set_int('preferred-monitor', 1);
        await placed([back.connector], 'the second monitor');
        t.check(same(t.manager.docks, [b]), 'the second monitor: the dock goes there');
        t.settings.set_int('preferred-monitor', 0);
        await placed([first], 'the main monitor');

        // Mutter can report no monitor for a moment.
        const {display} = global;
        const changed = () => global.backend.get_monitor_manager().emit('monitors-changed');
        display.get_n_monitors = () => 0;
        changed();
        await t.wait(300);
        t.check(same(getDockActors(), [b]), 'no monitor: the dock waits');
        delete display.get_n_monitors;
        changed();
        await placed([first], 'the monitors are back');
        t.check(same(t.manager.docks, [b]), 'the monitors are back: the same dock');

        // A session changes nothing, until its overview does.
        Main.sessionMode.emit('updated');
        await placed([first], 'the session');
        t.check(same(t.manager.docks, [b]), 'the session: the same dock');
        const {hasOverview} = Main.sessionMode;
        Main.sessionMode.hasOverview = false;
        Main.sessionMode.emit('updated');
        await t.until(() => t.dock && t.dock !== b && t.dock.opacity === 255, 'a dock without an overview');
        const without = t.dock;
        Main.sessionMode.hasOverview = hasOverview;
        Main.sessionMode.emit('updated');
        await t.until(() => t.dock && t.dock !== without, 'a dock for the new overview');
        await placed([first], 'an overview again');

        // A fault while adjusting ends with new docks.
        const last = t.dock;
        last.adjust = () => {
            throw new Error('adjusting fault');
        };
        changed();
        await t.until(() => t.dock && t.dock !== last, 'a new dock after a fault');
        await placed([first], 'after a fault');
    } finally {
        mouse.run_dispose();
        await monitors.destroy();
    }
}
