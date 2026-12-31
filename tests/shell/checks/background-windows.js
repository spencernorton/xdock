// monitors: 2
import Shell from 'gi://Shell';

import {A, B, Manager, scope, service, stopItem} from '../checks@xdock.test/background.js';

export async function run(t) {
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_boolean('isolate-workspaces', true);
    t.settings.set_boolean('isolate-monitors', true);
    await t.wait(350);
    const a = t.icon(`${A}.desktop`);
    const b = t.icon(`${B}.desktop`);
    const manager = new Manager(scope, service);
    Object.defineProperty(b.app, 'state', {value: Shell.AppState.STARTING, configurable: true});
    try {
        await t.until(() => a.backgroundRunning, 'initial browser dot');
        t.check(!b.backgroundRunning, 'no mark while starting');
        delete b.app.state;
        b.app.notify('state');
        await t.until(() => b.backgroundRunning, 'startup ends');
        manager.windowUnit = manager.path(scope);
        const web = await t.window(B);
        await t.until(() => manager.pids.includes(web.window.get_pid()), 'web app PID was checked');
        await t.until(() => !a.backgroundRunning, 'web app occupies the browser unit');
        t.check(!a._dot.visible, 'no browser dot');
        a.popupMenu();
        t.check(!stopItem(a), 'no browser stop');
        a._menu.close();
        t.check(b.running && !b.backgroundRunning, 'a window takes precedence');
        b.popupMenu();
        t.check(!stopItem(b) && b._menu._quitMenuItem.visible, 'Quit unchanged for an app with windows');
        b._menu.close();

        // Give the window its own unrelated unit so only the unfiltered window check protects it.
        manager.windowUnit = '/other';
        web.window.move_to_monitor(1 - b.monitorIndex);
        web.window.change_workspace_by_index(1, false);
        await t.until(() => !b.running && b.windowsCount === 0, 'window outside the isolated dock');
        manager.change(scope, false);
        manager.change(scope, true);
        await t.until(() => a.backgroundRunning, 'browser free again');
        t.check(!b.backgroundRunning && !b._dot.visible, 'no background mark on an isolated workspace');
        manager.windowUnit = null;
        manager.change('app-unrelated.service', true);
        await t.wait(1300);
        t.check(a.backgroundRunning, 'a window outside all units says nothing against it');
        manager.windowUnit = undefined;
        manager.change('app-unrelated.service', false);
        await t.until(() => !a.backgroundRunning, 'unknown window owner suppresses mark');
        manager.windowUnit = '/other';
        manager.change('app-unrelated.service', true);
        await t.until(() => a.backgroundRunning, 'known again');
        manager.deserted = true;
        manager.change('app-unrelated.service', false);
        await t.until(() => !a.backgroundRunning, 'only a helper of a web app is left');
        await web.close();
        await t.wait(750);
        t.check(!b.backgroundRunning, 'no flash on close');
        await t.until(() => b.backgroundRunning, 'last window gone for one second');
    } finally {
        delete b.app.state;
        manager.close();
    }
}
