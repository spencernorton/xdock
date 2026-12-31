import Gio from 'gi://Gio';

import {A, B, Manager, Monitor, stopItem} from '../checks@xdock.test/background.js';

export async function run(t) {
    t.settings.set_boolean('dock-fixed', true);
    const monitor = new Monitor(A);
    const a = t.icon(`${A}.desktop`);
    const b = t.icon(`${B}.desktop`);
    const actions = [];
    const spawn = Gio.Subprocess.new;
    let manager = null;
    a.app.activate_action = (...args) => actions.push(args);
    try {
        await t.until(() => a._dot.visible, 'portal works without systemd');
        t.check(a._dot.opacity === 115 && a._dot.scale_x < 1, 'quiet default dot');
        a.popupMenu();
        stopItem(a).activate(null);
        await t.until(() => actions.length, 'Flatpak quit');
        t.equal(actions, [['quit', null, 0, -1, null]], 'Shell quit arguments');
        monitor.change(B);
        await t.until(() => !a._dot.visible && b._dot.visible, 'portal property change');
        t.equal(a._dot.scale_x, 1, 'default scale restored');
        const commands = [];
        Gio.Subprocess.new = argv => commands.push(argv);
        b.app.activate_action = () => {
            throw new Error('No exported action');
        };
        b.popupMenu();
        stopItem(b).activate(null);
        await t.until(() => commands.length, 'failed Flatpak quit falls back');
        t.equal(commands, [['flatpak', 'kill', B]], 'only this Flatpak');
        monitor.change();
        await t.until(() => !b._dot.visible, 'last portal entry removed');

        // Flatpak puts a random number into its scope, not a process id.
        manager = new Manager(`app-flatpak-${A.replaceAll('-', '\\x2d')}-4000000000.scope`);
        manager.deserted = true;
        manager.windowUnit = null;
        await t.wait(300);
        monitor.change(A);
        await t.until(() => a._dot.visible, 'Flatpak with a scope of its own');
        // It accepts the request to quit but goes on.
        commands.length = 0;
        a.popupMenu();
        stopItem(a).activate(null);
        await t.until(() => commands.length, 'an app that does not quit is stopped', 8000);
        t.equal(commands, [['flatpak', 'kill', A]], 'only this Flatpak');
    } finally {
        Gio.Subprocess.new = spawn;
        delete a.app.activate_action;
        delete b.app.activate_action;
        monitor.close();
        manager?.close();
    }
}
