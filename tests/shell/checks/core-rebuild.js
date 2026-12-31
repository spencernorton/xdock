// timeout: 45
// monitors: 2
// expect-errors: (cleanup fault|creation fault)
// A rebuild of the docks ends with docks, whatever fails on the way: a fault
// while the old ones go is only logged, and a fault while the new ones are
// made is tried again. Only when that fails too the stock dash takes over.
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    // Without a graphics card the Shell animates nothing by itself.
    global.force_animations = true;
    const {manager, settings} = t;
    const stockDash = Main.overview._overview.controls.get_children()
        .find(child => child instanceof Dash.Dash);
    const containers = () => Main.uiGroup.get_children()
        .filter(actor => actor.name === 'xdockContainer');
    const rebuilt = async (message, before, timeout) => {
        await t.until(() => manager.mainDock && !before.includes(manager.mainDock), message, timeout);
        await t.wait(300);
        const monitors = containers().map(dock => dock.monitorIndex).sort();
        t.equal(monitors, Main.layoutManager.monitors.map((_m, i) => i), `${message}: one dock for each monitor`);
        t.check(!stockDash.visible, `${message}: the stock dash stays hidden`);
    };
    let before = [];
    const rebuild = () => {
        before = containers();
        manager._toggle();
    };

    settings.set_boolean('multi-monitor', true);
    await t.until(() => containers().length === 2, 'a dock on both monitors');

    // Cleanup faults.
    manager._workspaceIsolation.destroy = () => {
        throw new Error('cleanup fault');
    };
    rebuild();
    await rebuilt('after a cleanup fault', before);

    const {_overviewIntegration: overview} = manager;
    const restoreDash = overview._methodInjections.removeWithLabel;
    overview._methodInjections.removeWithLabel = function (label) {
        overview._methodInjections.removeWithLabel = restoreDash;
        restoreDash.call(this, label);
        throw new Error('cleanup fault');
    };
    rebuild();
    await rebuilt('after a fault in the overview', before);

    // The fault hits when the first dock is already there.
    let faults = 0, attempts = 0;
    const createDock = manager._createDock;
    manager._createDock = function (params) {
        const dock = createDock.call(this, params);
        if (!params.isMain) {
            attempts++;
            if (faults-- > 0)
                throw new Error('creation fault');
        }
        return dock;
    };
    faults = 1;
    rebuild();
    await t.until(() => attempts === 1, 'the first attempt');
    t.equal(containers().length, 0, 'half of the docks are not kept');
    await rebuilt('after one creation fault', before, 3000);
    t.equal(attempts, 2, 'the second attempt succeeds');

    // Twice, and the stock dash is there to use.
    faults = 2;
    attempts = 0;
    rebuild();
    await t.until(() => attempts === 2, 'the second attempt', 3000);
    await t.wait(1500);
    t.equal(attempts, 2, 'no further attempt by itself');
    t.equal(containers().length, 0, 'no dock');
    t.check(stockDash.visible, 'the stock dash is back');
    t.equal(Main.overview._overview.controls.dash === stockDash, true, 'the overview uses the stock dash');

    // The next ordinary trigger tries again.
    settings.set_enum('dock-position', 3);
    await rebuilt('after the next change of a setting', before);

    // A trigger during the pause does not add a second set of docks.
    faults = 1;
    attempts = 0;
    rebuild();
    await t.until(() => attempts === 1, 'the failed attempt');
    settings.set_enum('dock-position', 2);
    await rebuilt('after a change during the pause', before);
    await t.wait(1500);
    t.equal(containers().length, 2, 'the pending retry is dropped');

    // Unlocking enables the extension anew. A fault there is no other case.
    const {uuid} = t.extension;
    const {ctrlAltTabManager} = Main;
    const {addGroup} = ctrlAltTabManager;
    Main.extensionManager.disableExtension(uuid);
    await t.until(() => !t.manager, 'XDock to go');
    ctrlAltTabManager.addGroup = function () {
        delete ctrlAltTabManager.addGroup;
        t.equal(this.addGroup, addGroup, 'the fault is over');
        throw new Error('creation fault');
    };
    Main.extensionManager.enableExtension(uuid);
    await t.until(() => containers().length === 2, 'the docks after a fault at the start', 3000);
    t.equal(t.extension.state, 1, 'the extension is active');
    await t.wait(1500);
    t.equal(containers().length, 2, 'one dock for each monitor');
}
