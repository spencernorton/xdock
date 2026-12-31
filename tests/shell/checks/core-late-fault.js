// timeout: 45
// monitors: 2
// expect-errors: late fault
// A dock finishes its set-up only after it was painted once. A fault in that
// part counts like any other fault while the docks are made: they are tried
// again, and when that fails too the stock dash takes over.
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    const stockDash = Main.overview._overview.controls.get_children()
        .find(child => child instanceof Dash.Dash);
    const containers = () => Main.uiGroup.get_children()
        .filter(actor => actor.name === 'xdockContainer');
    const {docks} = t.extension.stateObj;
    let faults = 0, attempts = 0;
    const prototype = Object.getPrototypeOf(t.dock);
    const {_initialize: initialize} = prototype;
    prototype._initialize = function () {
        attempts++;
        if (faults-- > 0)
            throw new Error('late fault');
        initialize.call(this);
    };
    const complete = async message => {
        await t.until(() => faults < 0 && containers().length === 2 &&
            containers().every(dock => dock.opacity === 255), message);
        t.equal(t.manager.docks.length, 2, `${message}: both are managed`);
        t.check(!stockDash.visible, `${message}: the stock dash stays hidden`);
    };

    try {
        t.settings.set_boolean('multi-monitor', true);
        await complete('a dock on both monitors');

        faults = 1;
        t.manager._toggle();
        await complete('the docks after one late fault');

        faults = 2;
        attempts = 0;
        t.manager._toggle();
        await t.until(() => attempts === 2, 'the second attempt');
        await t.until(() => stockDash.visible, 'the stock dash');
        t.equal(containers().length, 0, 'no transparent dock is left');
        t.equal(docks.list().length, 0, 'the interface knows of no dock');
        await t.wait(1500);
        t.equal(attempts, 2, 'no further attempt by itself');

        faults = 0;
        t.settings.set_enum('dock-position', 3);
        await complete('the docks after the next change of a setting');

        // Unlocking enables the extension anew.
        const {uuid} = t.extension;
        Main.extensionManager.disableExtension(uuid);
        await t.until(() => !t.manager, 'XDock to go');
        faults = 1;
        Main.extensionManager.enableExtension(uuid);
        await complete('the docks after a late fault at the start');
        t.equal(t.extension.state, 1, 'the extension is active');
    } finally {
        prototype._initialize = initialize;
    }
}
