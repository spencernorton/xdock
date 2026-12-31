import Clutter from 'gi://Clutter';

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    async function activate(label) {
        launcher.open(t.dock.dash.showAppsButton);
        await t.wait(300);
        launcher._entry.set_text('Action Test');
        await t.wait(150);
        const tile = launcher._visibleButtons.find(b => b.app.get_id() === 'launcher-action.desktop');
        await t.click(...t.middle(tile), Clutter.BUTTON_SECONDARY);
        await t.wait(200);
        const item = tile._menu._getMenuItems().find(i => i.label?.text === label && i.visible);
        t.check(item, `menu offers ${label}`);
        await t.click(...t.middle(item));
        await t.wait(250);
        t.check(!tile._menu.isOpen, `${label} closes the result menu`);
        t.check(!launcher.isOpen, `${label} closes the launcher`);
    }
    await activate('Example Action');
    await activate('New Window');
}
