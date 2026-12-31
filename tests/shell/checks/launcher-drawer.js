export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    const member = 'xdock-popup-test-09.desktop';
    const drawer = launcher._drawers.create('Test Drawer');
    launcher._drawers.addApp(drawer, member);
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    launcher._selectDrawer(drawer);
    const ids = () => launcher._visibleButtons.map(button => button.app.get_id());
    t.equal(ids(), [member], 'browse the drawer');
    await t.type('popup test');
    t.check(ids().includes('xdock-popup-test-00.desktop'), 'find apps outside the drawer');
    t.equal(ids()[0], member, 'prefer a drawer member on a tie');
    launcher._entry.set_text('');
    t.equal(ids(), [member], 'return to the drawer after clearing');
    launcher.close({animate: false});
    await t.wait(300);
}
