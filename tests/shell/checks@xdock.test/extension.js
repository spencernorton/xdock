// Runs one file from tests/shell/checks in a private Shell, started by
// tests/shell/checks.sh, and reports the outcome in the log.
import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {createTools} from './tools.js';

export default class Checks extends Extension {
    enable() {
        // Extensions loaded before this one can be reloaded by a check. That
        // disables and enables this one as well, in the middle of its run.
        if (this._running || GLib.getenv('GNOME_SHELL_DEV_HARNESS') !== '1')
            return;
        this._running = true;
        const run = () => this._run()
            .then(() => console.log('XDOCK-CHECK result: pass'))
            .catch(error => console.log(`XDOCK-CHECK result: fail: ${error}\n${error.stack}`));
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connect('startup-complete', run);
        else
            run();
    }

    disable() {}

    async _run() {
        const tools = await createTools();
        const {run} = await import(`file://${GLib.getenv('XDOCK_CHECK')}`);
        try {
            await run(tools);
        } finally {
            tools.cleanup();
        }
    }
}
