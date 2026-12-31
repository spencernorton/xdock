// Run only in a private Shell with the popup-test desktop fixtures installed.
//
// A result's context menu must close when one of its items is chosen, even
// when that item changes the launcher's own catalog. "Pin to Dock" does: the
// deferred re-render used to run inside the menu's close() and destroy the
// menu before Shell's menu manager had popped its grab. Every later result
// menu then stayed on screen after a choice or a click elsewhere in the grid.
//
// This runs after the probe's last idle-frame check. Changing favorites arms
// GNOME Shell's 20 s deferred redisplay of the hidden overview, which paints
// one frame when it fires; anywhere earlier, that frame can land in another
// check's idle window.
/* eslint-disable no-await-in-loop -- ordered native input */
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const wait = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
const check = (condition, message) => {
    if (!condition)
        throw new Error(message);
};
const middle = actor => {
    const [x, y] = actor.get_transformed_position();
    return [x + actor.width / 2, y + actor.height / 2];
};
const shownAppMenus = () => Main.uiGroup.get_children()
    .filter(actor => actor.has_style_class_name?.('dock-app-menu') && actor.visible).length;

export async function run() {
    check(GLib.getenv('GNOME_SHELL_DEV_HARNESS') === '1', 'private test session required');
    const extension = Main.extensionManager.lookup('xdock@spencercnorton.github.io');
    check(extension?.state === 1, 'XDock must be active');
    const {DockManager} = await import(`file://${extension.path}/docking.js`);
    const manager = DockManager.getDefault();
    const launcher = manager._appLauncher;
    const settings = extension.stateObj.getSettings('org.gnome.shell.extensions.xdock');
    const favorites = global.settings.get_strv('favorite-apps');
    const position = settings.get_enum('dock-position');
    const fixed = settings.get_boolean('dock-fixed');
    const seat = global.stage.get_context().get_backend().get_default_seat();
    const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const move = (x, y) => pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    let held = 0;
    const click = async (button, [x, y]) => {
        move(x, y);
        await wait(120);
        held = button;
        pointer.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.PRESSED);
        await wait(60);
        pointer.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.RELEASED);
        held = 0;
        await wait(button === Clutter.BUTTON_SECONDARY ? 300 : 500);
    };
    const result = {};

    try {
        settings.set_boolean('dock-fixed', true);
        settings.set_enum('dock-position', St.Side.BOTTOM);
        Main.overview.hide();
        global.settings.set_strv('favorite-apps', ['xdock-popup-test-00.desktop']);
        await wait(500);

        launcher.open(manager.mainDock.dash.showAppsButton);
        await wait(200);
        launcher._entry.set_text('Popup Test');
        await wait(300);
        check(launcher.isOpen && launcher._visibleButtons.length >= 21, 'the launcher must show the fixtures');

        const launcherGrabs = Main.modalCount;
        const pinned = new Set(global.settings.get_strv('favorite-apps'));
        const buttons = new Set(launcher._visibleButtons);
        const unpinned = launcher._visibleButtons.filter(item => !pinned.has(item.app.get_id()))[2];
        const appId = unpinned.app.get_id();
        await click(Clutter.BUTTON_SECONDARY, middle(unpinned));
        check(launcher._iconMenuOpen && shownAppMenus() === 1, 'right-click must open the result menu');
        const pinItem = unpinned._menu._getMenuItems()
            .find(item => item.label?.text === 'Pin to Dock' && item.visible);
        check(pinItem, 'an unpinned result must offer Pin to Dock');
        await click(Clutter.BUTTON_PRIMARY, middle(pinItem));
        check(global.settings.get_strv('favorite-apps').includes(appId),
            'Pin to Dock must pin the application');
        check(!launcher._iconMenuOpen && shownAppMenus() === 0 && Main.modalCount === launcherGrabs,
            `choosing an item must close its menu: ${shownAppMenus()} menus, ${Main.modalCount} grabs`);
        check(launcher.isOpen, 'closing a result menu must leave the launcher open');
        check(launcher._visibleButtons[1] === unpinned &&
            launcher._visibleButtons.length === buttons.size &&
            launcher._visibleButtons.every(item => buttons.has(item)),
        'pinning must reorder existing results without rebuilding their actors');
        result.chosenItem = 'pass';

        await click(Clutter.BUTTON_SECONDARY, middle(launcher._visibleButtons[2]));
        check(launcher._iconMenuOpen && shownAppMenus() === 1, 'a later result menu must open');
        // The menu can cover the centre of a full-width row. Click a visible
        // part of another result and verify the actual pick before dismissing.
        const other = launcher._visibleButtons[4];
        const [left, top] = other.get_transformed_position();
        const point = [left + 18, top + other.height / 2];
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, ...point);
        check(picked === other || other.contains(picked), 'another result must be exposed');
        await click(Clutter.BUTTON_PRIMARY, point);
        check(!launcher._iconMenuOpen && shownAppMenus() === 0 && Main.modalCount === launcherGrabs,
            `a click in the grid must close a later result menu: ${shownAppMenus()} menus`);
        check(launcher.isOpen, 'dismissing a result menu must not activate the result under it');
        global.settings.set_strv('favorite-apps', ['xdock-popup-test-00.desktop']);
        await wait(200);
        check(launcher._visibleButtons[3] === unpinned, 'unpinning must restore the original order');
        // A background reorder can move the selected result by several
        // pages while the keyboard is still in the search entry.
        move(30, 30);
        await wait(100);
        const last = launcher._visibleButtons.at(-1);
        launcher._focusResult(launcher._visibleButtons.length - 1);
        launcher._entry.grab_key_focus();
        for (const added of [true, false]) {
            const next = ['xdock-popup-test-00.desktop'];
            if (added)
                next.push(last.app.get_id());
            global.settings.set_strv('favorite-apps', next);
            // eslint-disable-next-line no-await-in-loop
            await wait(200);
            check(launcher._visibleButtons[launcher._selectedIndex] === last &&
                launcher._isBadgeOnScreen(last), 'a background reorder must keep the selection visible');
        }
        result.visibleSelection = 'pass';
        // A real metadata or policy refresh must still discard stale actors.
        launcher._invalidateCatalog();
        await wait(150);
        check(launcher._visibleButtons.every(item => !buttons.has(item)),
            'metadata refresh must rebuild even when desktop IDs match');
        result.laterMenu = 'pass';
        return result;
    } finally {
        if (held)
            pointer.notify_button(GLib.get_monotonic_time(), held, Clutter.ButtonState.RELEASED);
        launcher.close({animate: false});
        global.settings.set_strv('favorite-apps', favorites);
        settings.set_enum('dock-position', position);
        settings.set_boolean('dock-fixed', fixed);
        await wait(500);
    }
}
