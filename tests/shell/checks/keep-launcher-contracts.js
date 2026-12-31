// timeout: 60
// Launcher contracts previously only checked by source text: drawer removal
// context menu, LTR/RTL sidebar arrow keys, inner-menu Escape, and Lock button.
import Clutter from 'gi://Clutter';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

const APP_ID = 'xdock-popup-test-09.desktop';

function setDirectionTree(actor, direction) {
    actor.set_text_direction(direction);
    actor.get_children().forEach(child => setDirectionTree(child, direction));
}

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    const systemActions = SystemActions.getDefault();
    const origActivateLock = systemActions.activateLockScreen;
    let drawerId = null;

    try {
        drawerId = launcher._drawers.create('Keep Drawer');
        launcher._drawers.addApp(drawerId, APP_ID);

        t.check(launcher.open(t.dock.dash.showAppsButton), 'open launcher');
        await t.until(() => launcher.isOpen && launcher._visibleButtons.length > 0 &&
            launcher._menu.actor.opacity === 255 &&
            !launcher._menu.actor.get_transition('opacity') &&
            launcher._drawerList.get_last_child()?.get_transformed_size()[0] > 10,
        'launcher settled open');

        // 1. In All Apps (not a drawer), "Remove from" must not appear.
        const allAppsRow = launcher._drawerList.get_last_child();
        await t.click(...t.middle(allAppsRow));
        await t.until(() => allAppsRow.has_style_class_name('selected') &&
            launcher._visibleButtons.some(b => b.app.get_id() === APP_ID),
        'All Apps shows target app');
        const allAppsTile = launcher._visibleButtons.find(b => b.app.get_id() === APP_ID);
        await t.click(...t.middle(allAppsTile), Clutter.BUTTON_SECONDARY);
        await t.until(() => allAppsTile._menu?.isOpen, 'context menu open in All Apps');
        const hasRemoveInAll = allAppsTile._menu._getMenuItems().some(
            item => item.label?.text?.startsWith('Remove from '));
        t.equal(hasRemoveInAll, false, 'All Apps must not offer Remove from drawer');

        // 2. Escape closes the inner context menu while keeping the launcher open.
        await t.key(Clutter.KEY_Escape);
        await t.until(() => !allAppsTile._menu.isOpen, 'Escape closes inner menu');
        t.equal(launcher.isOpen, true, 'launcher stays open after inner menu Escape');

        // 3. In the drawer, "Remove from Keep Drawer" appears and removes the app.
        launcher._selectDrawer(drawerId);
        await t.until(() => launcher._visibleButtons.length === 1 &&
            launcher._visibleButtons[0].app.get_id() === APP_ID &&
            launcher._visibleButtons[0].mapped &&
            launcher._visibleButtons[0].get_transformed_size()[0] > 10,
        'drawer shows allocated filed app');
        // Wait for layout to place the reused button at the top of the drawer grid.
        const drawerTile = launcher._visibleButtons[0];
        const [, gridTop] = launcher._grid.get_transformed_position();
        await t.until(() => Math.abs(drawerTile.get_transformed_position()[1] - gridTop) < 40,
            'drawer tile positioned at top of grid');
        await t.click(...t.middle(drawerTile), Clutter.BUTTON_SECONDARY);
        await t.until(() => drawerTile._menu?.isOpen, 'drawer tile menu open');
        const removeItem = drawerTile._menu._getMenuItems().find(
            item => item.label?.text === 'Remove from Keep Drawer');
        t.check(Boolean(removeItem), 'drawer tile menu offers Remove from Keep Drawer');
        await t.until(() => removeItem.mapped && removeItem.get_transformed_size()[0] > 10,
            'Remove from Keep Drawer allocated');
        await t.click(...t.middle(removeItem));
        await t.until(() => !launcher._drawers.appIds(drawerId).includes(APP_ID),
            'Remove from Keep Drawer removes app from drawer');

        // 4. Sidebar arrow navigation mirrors between LTR and RTL.
        await t.click(...t.middle(allAppsRow));
        await t.until(() => launcher._visibleButtons.length > 0, 'All Apps results for arrow test');
        await t.key(Clutter.KEY_Down);
        await t.until(() => launcher._visibleButtons[0].has_key_focus(), 'grid first tile focused');
        await t.key(Clutter.KEY_Left);
        await t.until(() => launcher._drawerList.contains(global.stage.key_focus),
            'LTR Left enters sidebar');
        await t.key(Clutter.KEY_Right);
        await t.until(() => launcher._visibleButtons[0].has_key_focus(),
            'LTR Right returns to grid');

        setDirectionTree(launcher._menu.actor, Clutter.TextDirection.RTL);
        launcher._renderResults('');
        await t.until(() => launcher._visibleButtons.length > 0, 'RTL results rendered');
        launcher._focusResult(0);
        await t.until(() => launcher._visibleButtons[0].has_key_focus(), 'RTL first tile focused');
        await t.key(Clutter.KEY_Right);
        await t.until(() => launcher._drawerList.contains(global.stage.key_focus),
            'RTL Right enters sidebar');
        await t.key(Clutter.KEY_Left);
        await t.until(() => launcher._visibleButtons[0].has_key_focus(),
            'RTL Left returns to grid');
        setDirectionTree(launcher._menu.actor, Clutter.TextDirection.LTR);
        launcher._renderResults('');

        // 5. Footer Lock Screen button reflects can-lock-screen and invokes lock action.
        const lockButton = launcher._footer.get_children().find(
            child => child.accessible_name === 'Lock Screen');
        t.check(Boolean(lockButton), 'Lock Screen footer button exists');
        t.equal(lockButton.visible, systemActions.can_lock_screen,
            'Lock Screen visibility matches can-lock-screen');
        if (lockButton.visible) {
            const [menuX] = launcher._menu.actor.get_transformed_position();
            const [menuW] = launcher._menu.actor.get_transformed_size();
            await t.until(() => lockButton.get_transformed_position()[0] < menuX + menuW / 2,
                'Lock Screen button returned to LTR footer position');
            let lockCalls = 0;
            systemActions.activateLockScreen = () => {
                lockCalls++;
            };
            await t.click(...t.middle(lockButton));
            await t.until(() => lockCalls === 1 && !launcher.isOpen,
                'Lock Screen button triggers activateLockScreen and closes launcher');
        } else {
            // Close launcher with Escape when no inner menu is open.
            await t.key(Clutter.KEY_Escape);
            await t.until(() => !launcher.isOpen, 'Escape closes launcher');
        }
    } finally {
        systemActions.activateLockScreen = origActivateLock;
        if (launcher.isOpen)
            launcher.close({animate: false});
        if (drawerId)
            launcher._drawers.delete(drawerId);
    }
}
