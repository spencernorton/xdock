// timeout: 45
// expect-errors: XDock goes on without its launcher
// When the launcher cannot open, the Apps button shows the app grid that time.
// The next click tries the launcher again, and only two failures in a row
// leave the button to the overview.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_enum('show-apps-action', 1);
    await t.until(() => t.dock.dash.showAppsButton.mapped, 'the button');
    const click = () => t.click(...t.middle(t.dock.dash.showAppsButton));
    const {launcher} = t;
    const failTimes = times => {
        launcher._applyResponsiveLayout = () => {
            if (!--times)
                delete launcher._applyResponsiveLayout;
            throw new Error('a check wants this');
        };
    };
    const gridInstead = async () => {
        await t.until(() => Main.overview.visible && !Main.overview.animationInProgress,
            'the app grid in its place');
        Main.overview.hide();
        await t.until(() => !Main.overview.visible, 'the overview to close');
    };

    failTimes(1);
    await click();
    await gridInstead();
    t.equal(t.manager.appLauncher === launcher, true, 'the launcher is still there');
    await click();
    await t.until(() => launcher.isOpen, 'the launcher at the second try');
    launcher.close();
    await t.until(() => !launcher.isOpen, 'the launcher to close');

    failTimes(2);
    await click();
    await gridInstead();
    await click();
    await gridInstead();
    t.equal(t.manager.appLauncher, null, 'given up after two in a row');
    await click();
    await gridInstead();
}
