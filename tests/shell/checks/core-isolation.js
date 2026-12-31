// timeout: 45
// Workspaces are isolated when the app switcher asks for it, and otherwise as
// XDock's own key says, also when that key changed in the meantime.
import Gio from 'gi://Gio';

export async function run(t) {
    // The Shell logs errors of its own when it ends right after it started.
    await t.wait(1500);
    const switcher = new Gio.Settings({schema_id: 'org.gnome.shell.app-switcher'});
    const {settings} = t.manager;
    let changes = 0;
    const id = settings.connect('changed::isolate-workspaces', () => changes++);
    const expect = async (external, own, isolated) => {
        switcher.set_boolean('current-workspace-only', external);
        t.settings.set_boolean('isolate-workspaces', own);
        Gio.Settings.sync();
        await t.wait(50);
        t.equal(settings.isolateWorkspaces, isolated, `switcher ${external}, own ${own}`);
    };

    await expect(false, false, false);
    await expect(false, true, true);
    await expect(false, false, false);
    await expect(true, false, true);
    // Set while the app switcher decides.
    await expect(true, true, true);
    changes = 0;
    await expect(false, true, true);
    t.check(changes > 0, 'the docks hear of the app switcher');
    await expect(true, false, true);
    await expect(false, false, false);
    settings.disconnect(id);
}
