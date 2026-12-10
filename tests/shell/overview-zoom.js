// Run only in a private Shell. Opening the overview hides its drop shadows for
// a few frames. They must all be back once it is open, including when the
// overview is closed while they are still coming in.
import GLib from 'gi://GLib';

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
        return {held};
    } finally {
        Main.overview.hide();
        global.force_animations = animations;
    }
}
