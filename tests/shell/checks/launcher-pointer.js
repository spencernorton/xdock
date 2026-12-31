export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    await t.type('popup test ');
    const tile = await t.until(() => launcher._visibleButtons[1], 'two results');
    const [x, y] = t.middle(tile);
    await t.move(x, y);
    t.equal(launcher._selectedIndex, 1, 'pointer selects second tile');
    await t.type('1');
    await t.wait(200);
    const replacement = launcher._visibleButtons[1];
    t.check(replacement !== tile && replacement?.hover, 'a new result under the pointer');
    t.equal(launcher._selectedIndex, 0, 'typing keeps the first result selected');
    await t.move(x + 3, y);
    t.equal(launcher._selectedIndex, 1, 'movement within the same tile selects it');
    launcher._results.moved = false;
    await t.move(...t.middle(launcher._visibleButtons[0]));
    launcher._results.moved = false;
    await t.move(...t.middle(launcher._visibleButtons[0]).map(n => n + 2));
    t.check(launcher._results.moved, 'a late page cannot push away the result under the pointer');
    launcher.close({animate: false});
    await t.wait(300);
}
