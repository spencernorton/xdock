// timeout: 45
// expect-errors: cleanup fault
// An old dock that cannot be destroyed the usual way still leaves the screen.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // The Shell logs errors of its own when it ends right after it started.
    await t.wait(1500);
    const containers = () => Main.uiGroup.get_children()
        .filter(actor => actor.name === 'xdockContainer');
    const spoil = dock => {
        dock.destroy = () => {
            throw new Error('cleanup fault');
        };
    };

    const old = t.dock;
    let released = false;
    old.connect('destroy', () => (released = true));
    spoil(old);
    t.manager._toggle();
    await t.until(() => t.dock && t.dock !== old && t.dock.opacity === 255, 'the new dock');
    t.equal(containers().length, 1, 'docks on the screen');
    t.check(containers()[0] === t.dock, 'the dock on the screen is the managed one');
    t.check(released, 'the old one has released what it held');

    spoil(t.dock);
    const {uuid} = t.extension;
    Main.extensionManager.disableExtension(uuid);
    await t.until(() => !t.manager, 'XDock to go');
    t.equal(containers().length, 0, 'docks on the screen without XDock');
    Main.extensionManager.enableExtension(uuid);
    await t.until(() => t.dock, 'the dock for the cleanup');
}
