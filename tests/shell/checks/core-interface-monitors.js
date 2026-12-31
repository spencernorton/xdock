// timeout: 45
// monitors: 3
// The interface follows the docks of several monitors, also when one goes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const call = (method, parameters) => new Promise((resolve, reject) => {
    Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
        'org.gnome.Mutter.DisplayConfig', method, parameters, null,
        Gio.DBusCallFlags.NONE, -1, null, (connection, result) => {
            try {
                resolve(connection.call_finish(result).recursiveUnpack());
            } catch (error) {
                reject(error);
            }
        });
});

// Lay out the first screens in a row and turn the others off.
async function useScreens(count) {
    const [serial, monitors] = await call('GetCurrentState', null);
    const logical = monitors.slice(0, count).map(([[connector], modes], i) =>
        [i * 1280, 0, 1, 0, i === 0, [[connector, modes[0][0], {}]]]);
    await call('ApplyMonitorsConfig',
        new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, logical, {}]));
}

export async function run(t) {
    const {docks} = t.extension.stateObj;
    let last = docks.list();
    const id = docks.connect('changed', () => (last = docks.list()));
    const at = () => last.map(dock => dock.monitor);
    const inPlace = message => last.forEach(({monitor, x, y, width, height}) => {
        const screen = Main.layoutManager.monitors[monitor];
        t.check(width > 0 && x >= screen.x && x + width <= screen.x + screen.width &&
            Math.round(y + height) === screen.y + screen.height, `${message}: strip on monitor ${monitor}`);
    });

    t.equal(at(), [0], 'one dock on the main monitor');
    t.settings.set_boolean('multi-monitor', true);
    await t.until(() => last.length === 3, 'three docks');
    await t.wait(500);
    t.equal(at(), [0, 1, 2], 'one for each monitor');
    inPlace('all displays');
    t.check(docks.get(2).actor.monitorIndex === 2, 'the entry of a monitor');

    t.settings.set_boolean('intellihide', false);
    await t.until(() => last.every(dock => !dock.shown), 'three hidden docks');
    t.equal(docks.show(2), true, 'show one');
    await t.until(() => last[2].shown, 'the third dock');
    t.equal(last.map(dock => dock.shown), [false, false, true], 'only that one is shown');
    t.settings.set_boolean('intellihide', true);

    // The main dock comes first, wherever it is.
    t.settings.set_boolean('multi-monitor', false);
    t.settings.set_int('preferred-monitor', 1);
    await t.until(() => last.length === 1 && last[0].monitor === 1, 'the dock on the second monitor');
    t.settings.set_boolean('multi-monitor', true);
    t.settings.set_int('preferred-monitor', 0);
    await t.until(() => last.length === 3 && last[0].monitor === 0, 'three docks again');

    // Nobody asks for a monitor that is gone, also not a dock at the top that
    // is measured before it is rebuilt.
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_enum('dock-position', 0);
    await t.until(() => last.length === 3 && last.every(dock => dock.side === 0), 'docks at the top');
    await t.wait(500);
    await useScreens(2);
    await t.until(() => at().join() === '0,1', 'two docks');
    t.settings.set_enum('dock-position', 2);
    t.settings.set_boolean('dock-fixed', false);
    await t.wait(700);
    inPlace('after one monitor went');
    await useScreens(3);
    await t.until(() => at().join() === '0,1,2', 'the dock on the new monitor');
    await t.wait(700);
    inPlace('after it came back');
    docks.disconnect(id);
}
