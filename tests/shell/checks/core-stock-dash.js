// timeout: 45
// Another dock can be in the overview before this one. XDock then still hides
// the Shell's dash, and leaves the other dock's alone: taking that one for the
// Shell's hides it and squeezes it to one pixel.
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import St from 'gi://St';
import GObject from 'gi://GObject';

const OtherDash = GObject.registerClass(class OtherDash extends St.Widget {
    _init() {
        super._init({width: 300, height: 80});
        this.showAppsButton = new St.Button({toggle_mode: true});
        this.iconSize = 48;
        this._maxHeight = -1;
        this.add_child(this.showAppsButton);
    }

    setMaxSize() {}
});

export async function run(t) {
    // The Shell logs errors of its own when it ends right after it started.
    await t.wait(1500);
    const {controls} = Main.overview._overview;
    const stockDash = controls.get_children().find(child => child instanceof Dash.Dash);
    const {uuid} = t.extension;

    Main.extensionManager.disableExtension(uuid);
    await t.until(() => !t.manager, 'XDock to go');
    t.equal([stockDash.visible, controls.dash === stockDash], [true, true], 'the stock dash is back');

    const other = new OtherDash();
    Main.uiGroup.add_child(other);
    controls.dash = other;
    Main.extensionManager.enableExtension(uuid);
    await t.until(() => t.dock?.getDockState() === 2, 'the dock');
    await t.wait(300);
    t.equal([other.visible, other.height], [true, 80], 'the other dock keeps its size');
    t.equal(stockDash.visible, false, 'the stock dash is hidden');
    t.check(t.dock._box.width > 100, 'XDock has a size');

    Main.extensionManager.disableExtension(uuid);
    await t.until(() => !t.manager, 'XDock to go again');
    t.equal(stockDash.visible, true, 'the stock dash is back again');
    other.destroy();
    Main.extensionManager.enableExtension(uuid);
    await t.until(() => t.dock, 'the dock for the cleanup');
}
