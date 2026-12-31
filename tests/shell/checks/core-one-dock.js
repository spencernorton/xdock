// timeout: 45
// Ubuntu's dock goes once when XDock starts beside it, stays when somebody
// switches it on again, and comes back when XDock is switched off.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UBUNTU = 'ubuntu-dock@ubuntu.com';

export async function run(t) {
    const {extensionManager: manager} = Main;
    const {uuid, stateObj} = t.extension;
    const other = manager.lookup(UBUNTU);
    const fate = () => t.settings.get_string('ubuntu-dock');
    const shown = () => other.state === 1;
    const lock = async () => {
        stateObj.disable();
        await t.wait(100);
        stateObj.enable();
        await t.until(() => t.dock, 'the dock after the lock');
        await t.wait(300);
    };
    await t.until(() => fate() === 'kept', 'a dock that was off already');

    t.settings.reset('ubuntu-dock');
    manager.enableExtension(UBUNTU);
    await t.until(shown, "Ubuntu's dock");
    await lock();
    t.equal([shown(), other.enabled, fate()], [false, false, 'replaced'], 'one dock');

    manager.enableExtension(UBUNTU);
    await t.until(shown, "Ubuntu's dock, wanted");
    await lock();
    t.equal([shown(), fate()], [true, 'replaced'], 'a wanted dock stays');

    manager.disableExtension(UBUNTU);
    await t.until(() => !shown(), "Ubuntu's dock to go");
    manager.disableExtension(uuid);
    await t.until(() => shown() && !t.manager, "Ubuntu's dock in place of XDock");
    t.equal(fate(), 'unseen', 'ready for the next time');

    manager.enableExtension(uuid);
    await t.until(() => t.dock && !shown(), 'XDock in place of the other');
    await t.wait(300);
    t.equal([Boolean(t.dock), shown()], [true, false], 'and it stays so');
}
