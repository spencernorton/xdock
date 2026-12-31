import Clutter from 'gi://Clutter';

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    const row = launcher._drawerList.get_last_child();
    row.grab_key_focus();
    await t.click(...t.middle(row));
    await t.type('po');
    await t.until(() => launcher._entry.get_text() === 'po', 'typing after clicking All Apps');

    await t.key(Clutter.KEY_Down);
    t.check(launcher._visibleButtons[0].has_key_focus(), 'Down enters the grid');
    await t.type('p');
    await t.until(() => launcher._entry.get_text() === 'pop', 'typing from a result');
    row.grab_key_focus();
    await t.key(Clutter.KEY_space);
    t.check(row.has_key_focus(), 'Space belongs to the button');
    t.equal(launcher._entry.get_text(), '', 'All Apps ends the search');
    await t.type('po');
    await t.until(() => launcher._entry.get_text() === 'po', 'typing from the sidebar');
    await t.key(Clutter.KEY_Down);
    await t.type('12');
    await t.until(() => launcher._entry.get_text() === 'po12', 'digits typed from a result');
    await t.click(...t.middle(row));
    t.equal(launcher._entry.get_text(), '', 'a click on All Apps ends the search');

    // Escape leaves the innermost thing first.
    launcher._beginDrawerCreation();
    await t.until(() => launcher._drawerNameEntry.clutter_text.has_key_focus(), 'naming a drawer');
    await t.type('a1');
    t.equal(launcher._drawerNameEntry.get_text(), 'a1', 'the name');
    await t.key(Clutter.KEY_Escape);
    t.check(!launcher._drawerNameEntry.visible && launcher.isOpen, 'Escape ends the naming only');
    await t.key(Clutter.KEY_Escape);
    await t.until(() => !launcher.isOpen, 'Escape closes the launcher');
    await t.until(() => t.dock.dash.showAppsButton.has_key_focus(), 'back on the Apps button');
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    launcher.close({animate: false});
    await t.wait(300);
}
