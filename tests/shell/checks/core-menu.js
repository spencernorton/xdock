// timeout: 45
// The number overlay of the shortcut ends after a while. A menu that is open
// by then keeps the dock.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const [HIDDEN, SHOWN] = [0, 2];
    t.settings.set_boolean('intellihide', false);
    t.settings.set_double('shortcut-timeout', 0.3);
    await t.move(640, 300);
    await t.until(() => t.dock.getDockState() === HIDDEN, 'the dock to hide');

    t.manager._keyboardShortcuts._showOverlay();
    await t.until(() => t.dock.getDockState() === SHOWN, 'the shortcut to show the dock');
    const icon = t.icon('xdock-popup-test-00.desktop');
    icon.popupMenu();
    await t.wait(1000);
    t.check(icon._menu.isOpen, 'the menu is open');
    t.equal(t.dock.getDockState(), SHOWN, 'the dock under its open menu');
    icon._menu.close();
    await t.until(() => t.dock.getDockState() === HIDDEN, 'the dock to hide after the menu');

    const item = Main.ctrlAltTabManager._items.find(({root}) => root === t.dock.dash);
    t.equal(item.name, 'Dock', 'the name in the Ctrl+Alt+Tab switcher');
}
