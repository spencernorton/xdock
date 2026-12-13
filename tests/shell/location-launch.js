// Exercise the real Shell.App wrapper with a controlled handler. A regression
// must fail the probe without actually opening a file manager.
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function locationLaunch() {
    if (GLib.getenv('GNOME_SHELL_DEV_HARNESS') !== '1')
        throw new Error('private test session required');
    const xdock = Main.extensionManager.lookup('xdock@spencercnorton.github.io');
    const {Trash} = await import(`${xdock.dir.get_uri()}/locations.js`);
    let trash = new Trash();
    let requests = 0;
    let launches = 0;
    let workers = 0;
    try {
        const app = trash.getApp();
        const info = app.appInfo;
        await info.prewarmHandlerApp();
        info._handlerApp = null;
        info.getHandlerApp = () => {
            if (!info._handlerApp) {
                workers++;
                throw new Error('a cold launch used synchronous lookup');
            }
            return info._handlerApp;
        };
        const handler = {
            launch_uris(uris, context) {
                if (uris.length !== 1 || uris[0] !== info.location.get_uri() || !context)
                    throw new Error('launch lost its location or context');
                launches++;
                return true;
            },
        };
        let finish;
        info._getHandlerAppAsync = () => new Promise(resolve => {
            requests++;
            finish = () => resolve(handler);
        });
        const warming = info.prewarmHandlerApp();
        app.launch(0, -1, Shell.AppLaunchGpu.APP_PREF);
        if (requests !== 1 || launches || workers)
            throw new Error('a launch did not join the pending handler lookup');
        finish();
        await warming;
        await Promise.resolve();
        if (launches !== 1 || info._handlerAppRequest)
            throw new Error('a cold launch did not finish exactly once');
        app.open_new_window(-1);
        if (launches !== 2 || requests !== 1 || workers)
            throw new Error('the cached handler was not reused immediately');

        info._handlerApp = null;
        app.open_new_window(-1);
        const pending = info.prewarmHandlerApp();
        trash.destroy();
        trash = null;
        finish();
        await pending;
        await Promise.resolve();
        if (launches !== 2 || requests !== 2 || workers || info._handlerApp)
            throw new Error('a disposed location opened or retained a late handler');
        return {requests, launches, workers};
    } finally {
        trash?.destroy();
    }
}
