// Run only in a private Shell. Opening the overview hides its drop shadows for
// a few frames. They must all be back once it is open, including when the
// overview is closed while they are still coming in.
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const wait = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});

async function settle(visible) {
    for (let i = 0; i < 50; i++) {
        if (Main.overview.visible === visible && !Main.overview.animationInProgress)
            return;
        // eslint-disable-next-line no-await-in-loop
        await wait(100);
    }
    throw new Error('the overview did not finish its transition');
}

function checkAppearance(motion) {
    const background = new St.Widget({style: 'padding: 2px;'});
    const icon = new St.Widget({opacity: 120});
    const views = [{_workspaces: [{_background: background, _windows: [{_icon: icon}]}]}];
    try {
        motion.staggerShadows(views);
        if (!background.style.includes('padding: 2px;') ||
            !background.style.includes('box-shadow: none;') || icon.opacity)
            throw new Error('zoom did not preserve styling while hiding shadows');
        motion.finish();
        if (background.style !== 'padding: 2px;' || icon.opacity !== 120)
            throw new Error('zoom cleanup overwrote existing appearance');

        motion.staggerShadows(views);
        background.set_style('padding: 4px;');
        icon.opacity = 80;
        motion.finish();
        if (background.style !== 'padding: 4px;' || icon.opacity !== 80)
            throw new Error('zoom cleanup overwrote another change');
    } finally {
        background.destroy();
        icon.destroy();
    }
}

export async function run() {
    if (GLib.getenv('GNOME_SHELL_DEV_HARNESS') !== '1')
        throw new Error('private test session required');
    const animations = global.force_animations;
    const spaces = () => Main.overview._overview.controls._workspacesDisplay
        ._workspacesViews.flatMap(view => (view._workspacesView ?? view)._workspaces);
    global.force_animations = true;
    try {
        Main.overview.show();
        const held = spaces().filter(space => space._background.style).length;
        if (!held)
            throw new Error('the zoom started with every shadow');
        await settle(true);
        await wait(500);
        const stuck = spaces().filter(space => space._background.style ||
            space._windows.some(({_icon: icon}) => icon.opacity !== 255)).length;
        if (stuck)
            throw new Error(`${stuck} workspaces kept their shadows hidden`);
        Main.overview.hide();
        await settle(false);

        Main.overview.show();
        await wait(30);
        Main.overview.hide();
        await settle(false);
        const shell = Main.extensionManager;
        const uuid = 'xdock@spencercnorton.github.io';
        const extension = shell.lookup(uuid);
        const {DockManager} = await import(`file://${extension.path}/docking.js`);
        const motion = DockManager.getDefault()._overviewIntegration._motion;
        checkAppearance(motion);

        // An in-flight transition belongs to Shell and can outlive XDock.
        // Disabling must detach its callback before the next frame.
        const guard = motion._pauseGuard;
        Main.overview.show();
        await wait(30);
        if (!Main.overview.animationInProgress)
            throw new Error('expected to disable during a zoom');
        try {
            await shell.disableExtension(uuid);
            // Shell 51 serializes settings changes, so disabling may complete
            // in a later turn of the main loop.
            for (let i = 0; i < 30 && extension.state !== 2; i++) {
                // eslint-disable-next-line no-await-in-loop
                await wait(10);
            }
            if (extension.state !== 2 || !Main.overview.animationInProgress)
                throw new Error('the dock must disable during a zoom');
            const last = guard._moved;
            await settle(true);
            if (guard._id || guard._moved !== last)
                throw new Error('a disabled dock scheduled more overview work');
        } finally {
            Main.overview.hide();
            await settle(false);
            await shell.enableExtension(uuid);
            await wait(350);
        }
        return {held, appearance: 'pass', teardown: 'pass'};
    } finally {
        Main.overview.hide();
        global.force_animations = animations;
    }
}
