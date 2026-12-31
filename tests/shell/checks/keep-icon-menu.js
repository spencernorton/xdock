// Removing an icon with its menu open must leave no menu or Shell errors.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

async function open(t, id) {
    const icon = await t.until(() => t.icon(id)?.mapped && t.icon(id), id);
    icon.popupMenu();
    let destroyed = false;
    icon._menu.actor.connect('destroy', () => (destroyed = true));
    await t.wait(300);
    t.check(icon._menu.isOpen, 'the app menu is open');
    return () => destroyed;
}

export async function run(t) {
    t.settings.set_boolean('dock-fixed', true);
    await t.until(() => t.dock?.getDockState() === 2, 'the fixed dock');
    const app = 'xdock-popup-test-00';
    const client = await t.window(app);
    const gone = await open(t, `${app}.desktop`);
    global.settings.set_strv('favorite-apps', ['xdock-popup-test-01.desktop']);
    await client.close();
    await t.until(gone, 'the menu of the removed app to go');
    const disabled = await open(t, 'xdock-popup-test-01.desktop');
    Main.extensionManager.disableExtension(t.extension.uuid);
    await t.until(disabled, 'the menu to go with the dock');
    await t.wait(300);
}
