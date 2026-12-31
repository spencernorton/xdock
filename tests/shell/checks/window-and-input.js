// The tools themselves: a window belongs to its app on the dock, and pointer
// and keyboard reach the Shell.
export async function run(t) {
    const icon = await t.until(() => t.icon('xdock-popup-test-00.desktop'), 'the pinned app');
    t.check(!icon.running, 'nothing runs yet');
    const client = await t.window('xdock-popup-test-00', 'A window');
    await t.until(() => t.icon('xdock-popup-test-00.desktop').running, 'the running mark');

    t.settings.set_enum('show-apps-action', 1);
    t.launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    await t.type('test 03');
    t.equal(t.launcher._entry.get_text(), 'test 03', 'typing reaches the launcher');
    t.launcher.close();
    await client.close();
    await t.until(() => !t.icon('xdock-popup-test-00.desktop').running, 'the mark to go');
}
