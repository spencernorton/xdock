export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    await t.move(30, 30);
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    launcher._entry.set_text('Popup Test');
    await t.wait(400);
    const last = launcher._visibleButtons.at(-1);
    launcher._focusResult(launcher._visibleButtons.length - 1);
    launcher._entry.grab_key_focus();
    const favorites = global.settings.get_strv('favorite-apps');
    const check = index => {
        t.check(launcher._visibleButtons[launcher._selectedIndex] === last,
            'reordering keeps the selected actor');
        t.equal(launcher._selectedIndex, index, 'new row index');
        t.check(launcher._isBadgeOnScreen(last), 'selected row visible after reorder');
    };
    global.settings.set_strv('favorite-apps', [...favorites, last.app.get_id()]);
    await t.wait(300);
    check(favorites.length);
    global.settings.set_strv('favorite-apps', favorites);
    await t.wait(300);
    check(launcher._visibleButtons.length - 1);
    launcher.close({animate: false});
}
