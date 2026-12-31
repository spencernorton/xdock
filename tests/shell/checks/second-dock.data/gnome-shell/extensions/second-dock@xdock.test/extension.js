// Minimal stand-in dock extension mirroring how Dash to Dock interacts with
// Main.overview.dash and Main.layoutManager.addChrome.
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export default class SecondDockExtension extends Extension {
    enable() {
        const monitor = Main.layoutManager.primaryMonitor;
        this._dash = new Dash.Dash();
        this._container = new St.Bin({
            name: 'secondDockContainer',
            child: this._dash,
            x: monitor.x,
            y: monitor.y + monitor.height - 64,
            width: monitor.width,
            height: 64,
        });
        Main.layoutManager.addChrome(this._container, {
            affectsStruts: true,
            trackFullscreen: true,
        });

        this._oldDash = Main.overview.dash;
        this._oldDashSignals = [];
        if (this._oldDash && !Main.overview.isDummy) {
            this._oldDash.hide();
            this._oldDash.set_height(1);
            this._oldDashSignals.push(
                this._oldDash.connect('notify::visible', () => this._oldDash?.hide()),
                this._oldDash.connect('notify::height', () => this._oldDash?.set_height(1))
            );
            Main.overview._overview.controls.dash = this._dash;
        }
    }

    disable() {
        if (this._oldDash) {
            for (const id of this._oldDashSignals ?? [])
                this._oldDash.disconnect(id);
            this._oldDashSignals = [];
            if (!Main.overview.isDummy && Main.overview._overview.controls.dash === this._dash)
                Main.overview._overview.controls.dash = this._oldDash;
            this._oldDash.show();
            this._oldDash.set_height(-1);
            this._oldDash = null;
        }
        if (this._container) {
            Main.layoutManager.removeChrome(this._container);
            this._container.destroy();
            this._container = null;
        }
        this._dash = null;
    }
}
