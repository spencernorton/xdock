// monitors: 1
// timeout: 90
// The monitors change at an awkward moment: beside a full-screen window, with
// a dock that has to make room for the panel, with the launcher open, or while
// the icons show their numbers.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createMonitorController} from '../checks@xdock.test/monitors.js';

export async function run(t) {
    global.force_animations = true;
    const monitors = createMonitorController(t);
    const {docks: api} = t.extension.stateObj;
    const index = connector => monitors.indexForConnector(connector);
    const on = (connector, label) => t.until(() => t.dock?.monitorIndex === index(connector) &&
        Main.layoutManager.findIndexForActor(t.dock) === index(connector), label);
    const failures = [];
    const open = [];
    const fullscreen = async (id, connector) => {
        const {window, close} = await t.window(id, 'A window');
        open.push(close);
        window.move_to_monitor(index(connector));
        window.make_fullscreen();
        return window;
    };
    const step = async (label, run_) => {
        try {
            await run_();
        } catch (error) {
            failures.push(`${label}: ${error.message}`);
        }
        t.launcher?.close({animate: false});
        while (open.length)
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await open.pop()();
        await t.wait(300);
    };

    try {
        const [first] = await monitors.connectorsByIndex();
        const second = await monitors.addVirtual({width: 1280, height: 800});
        t.settings.set_boolean('dock-fixed', true);
        t.settings.set_enum('show-apps-action', 1);

        await step('full screen', async () => {
            const window = await fullscreen('xdock-popup-test-00', first);
            await t.until(() => Main.layoutManager.monitors[index(first)].inFullscreen && !t.dock.visible,
                'the dock under a full-screen window');
            await monitors.setPrimary(second.connector);
            await t.until(() => t.dock.visible, 'the dock beside the full-screen window');
            await on(second.connector, 'the dock on the other monitor');
            await monitors.setPrimary(first);
            await t.until(() => t.dock.monitorIndex === index(first) && !t.dock.visible,
                'the dock to go under the full-screen window');
            await t.wait(300);
            t.equal(t.dock.visible, false, 'and to stay there');
            window.unmake_fullscreen();
            await t.until(() => t.dock.visible, 'the dock again');
        });

        await step('the panel', async () => {
            t.settings.set_enum('dock-position', 0);
            const place = () => {
                const [{monitor, y}] = api.list();
                return y - Main.layoutManager.monitors[monitor].y;
            };
            await t.until(() => t.dock?.opacity === 255 && api.list().length === 1 &&
                place() >= Main.panel.height && place() < 100, 'the dock below the panel');
            await t.wait(300);
            const below = place();
            t.settings.set_int('preferred-monitor', 1);
            await on(second.connector, 'the dock on the monitor without a panel');
            await t.wait(300);
            t.equal(place(), below - Main.panel.height, 'no gap where no panel is');
            t.settings.set_int('preferred-monitor', 0);
            await on(first, 'the dock on the main monitor');
            await t.wait(300);
            t.equal(place(), below, 'room for the panel');

            // The panel changes the monitor, the docks stay where they are.
            t.settings.set_boolean('multi-monitor', true);
            const places = () => Object.fromEntries(api.list().map(({monitor, y}) =>
                [monitor === index(first) ? 'first' : 'second', y - Main.layoutManager.monitors[monitor].y]));
            await t.until(() => api.list().length === 2, 'two docks');
            await t.wait(500);
            const beside = below - Main.panel.height;
            t.equal(places(), {first: below, second: beside}, 'room on the first monitor');
            await monitors.setPrimary(second.connector);
            await t.wait(500);
            t.equal(places(), {second: below, first: beside}, 'room on the second monitor');
            // What is seen, and not only what is reported.
            const [, seen] = t.dock.dash._background.get_transformed_position();
            t.equal(Math.round(seen - Main.layoutManager.monitors[index(second.connector)].y) >= Main.panel.height,
                true, 'the strip below the panel');
        });
        t.settings.set_boolean('multi-monitor', false);
        await monitors.setPrimary(first);
        t.settings.set_int('preferred-monitor', 0);
        t.settings.set_enum('dock-position', 2);
        await t.until(() => t.dock?.dash.showAppsButton.mapped && t.dock.opacity === 255, 'the dock at the bottom');
        await t.wait(500);

        await step('the launcher', async () => {
            await t.click(...t.middle(t.dock.dash.showAppsButton));
            await t.until(() => t.launcher.isOpen, 'the launcher');
            await monitors.setPrimary(second.connector);
            await on(second.connector, 'the dock on the other monitor');
            await t.until(() => !t.launcher.isOpen, 'no launcher without its dock');
            t.equal(Main.actionMode, 1, 'nothing holds the keyboard');

            // Opened in full screen it is on no dock at all.
            await fullscreen('xdock-popup-test-01', second.connector);
            await t.until(() => !t.dock.dash.mapped, 'the dock under the window');
            t.manager.toggleLauncher(t.dock);
            await t.until(() => t.launcher.isOpen, 'the launcher over the window');
            await monitors.setPrimary(first);
            await t.until(() => !t.launcher.isOpen, 'no launcher where no dock is');
        });

        await step('the numbers', async () => {
            t.settings.set_boolean('multi-monitor', true);
            await t.until(() => t.manager.docks.length === 2, 'two docks');
            t.settings.set_double('shortcut-timeout', 1);
            const stays = t.dock;
            t.manager._keyboardShortcuts._showOverlay();
            const numbers = () => stays.dash.getAppIcons().filter(icon => icon._numberOverlayBin?.visible).length;
            await t.until(() => numbers() > 0, 'the numbers');
            await second.remove();
            await t.until(() => t.manager.docks.length === 1, 'one dock');
            t.equal(t.dock === stays, true, 'the same dock');
            await t.wait(1500);
            t.equal(numbers(), 0, 'no number stays');
        });
        t.equal(failures, [], 'every moment');
    } finally {
        await monitors.destroy();
    }
}
