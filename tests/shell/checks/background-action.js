import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {A, B, Manager, scope, service, stopItem} from '../checks@xdock.test/background.js';

export async function run(t) {
    t.settings.set_boolean('dock-fixed', true);
    const extra = scope.replace('123', '456');
    const manager = new Manager(scope, service, extra);
    const a = t.icon(`${A}.desktop`);
    const b = t.icon(`${B}.desktop`);
    const group = new Gio.SimpleActionGroup();
    group.add_action(new Gio.SimpleAction({name: 'quit'}));
    const actions = [];
    for (const icon of [a, b]) {
        icon.app.get_action_group = () => group;
        icon.app.activate_action = (...args) => actions.push([icon.app.id, ...args]);
    }

    try {
        await t.until(() => a.backgroundRunning && b.backgroundRunning, 'two background apps');
        const start = GLib.get_monotonic_time();
        a.popupMenu();
        stopItem(a).activate(null);
        await t.until(() => actions.length === 1, 'quit action for A');
        b.popupMenu();
        stopItem(b).activate(null);
        await t.until(() => actions.length === 2, 'quit action for B');
        t.equal(actions, [A, B].map(id => [`${id}.desktop`, 'quit', null, 0, -1, null]), 'quit arguments');
        manager.change(extra, false);
        manager.change(extra, true);
        const client = await t.window(B);
        await t.until(() => b.running, 'B gains a window during grace period');
        await t.until(() => manager.stops.length, 'fallback after grace period', 6500);
        t.check(GLib.get_monotonic_time() - start >= 5000000, 'five seconds before fallback');
        await t.wait(400);
        t.equal(manager.stops, [[scope, 'replace']], 'stop only A, whose action had no effect');

        // No Shell signal between opening the menu and clicking. The stop must look up the PID anew.
        manager.windowUnit = manager.path(scope);
        const count = manager.pids.length;
        a.popupMenu();
        stopItem(a).activate(null);
        await t.until(() => manager.pids.length > count, 'fresh ownership check on click');
        await t.wait(200);
        t.equal(actions.length, 2, 'no quit action against a shared unit');
        t.equal(manager.stops.length, 1, 'no stop against a shared unit');
        await client.close();
    } finally {
        for (const icon of [a, b]) {
            delete icon.app.get_action_group;
            delete icon.app.activate_action;
        }
        manager.close();
    }
}
