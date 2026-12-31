// timeout: 60
// Dragging an app within the strip reorders pinned apps; dragging one out
// onto the Show Apps button unpins it.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

const APPS = [
    'xdock-popup-test-00.desktop',
    'xdock-popup-test-01.desktop',
    'xdock-popup-test-02.desktop',
];

const now = () => GLib.get_monotonic_time();

async function drag(pointer, fromX, fromY, toX, toY, wait, steps = 12) {
    pointer.notify_absolute_motion(now(), fromX, fromY);
    await wait(80);
    pointer.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
    await wait(80);
    try {
        for (let i = 1; i <= steps; i++) {
            const x = fromX + (toX - fromX) * (i / steps);
            const y = fromY + (toY - fromY) * (i / steps);
            pointer.notify_absolute_motion(now(), x, y);
            // eslint-disable-next-line no-await-in-loop -- ordered pointer steps
            await wait(30);
        }
        await wait(250);
    } finally {
        pointer.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
    }
}

export async function run(t) {
    const prevFavorites = global.settings.get_strv('favorite-apps');
    const seat = global.stage.get_context().get_backend().get_default_seat();
    const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);

    try {
        t.settings.set_boolean('dock-fixed', true);
        t.settings.set_boolean('magnify-icons', false);
        global.settings.set_strv('favorite-apps', APPS);
        await t.until(() => APPS.every(id => t.icon(id)) && t.dock.getDockState() === 2,
            'three pinned apps on fixed dock');

        // 1. Drag the first pinned app past the last pinned app to reorder.
        const first = t.icon(APPS[0]);
        const last = t.icon(APPS[2]);
        const [startX, startY] = t.middle(first);
        const [endX, endY] = t.middle(last);
        await drag(pointer, startX, startY, endX + 12, endY, t.wait);

        await t.until(() => {
            const current = global.settings.get_strv('favorite-apps');
            return current.length === 3 && current.indexOf(APPS[0]) > 0;
        }, 'dragging within strip to reorder favorite-apps');

        const reordered = global.settings.get_strv('favorite-apps');
        await t.until(() => {
            const xs = reordered.map(id => t.icon(id)?.get_transformed_position()[0] ?? -1);
            return xs.every(x => x >= 0) && xs[0] < xs[1] && xs[1] < xs[2];
        }, 'rendered icon order to match reordered favorites');

        // 2. Drag a pinned app out onto Show Apps (which becomes Unpin) to unpin it.
        const targetId = reordered[0];
        const targetIcon = await t.until(() => t.icon(targetId), 'icon to unpin');
        const showApps = t.dock.dash.showAppsButton;
        const [fromX, fromY] = t.middle(targetIcon);
        const [unpinX, unpinY] = t.middle(showApps);
        await drag(pointer, fromX, fromY, unpinX, unpinY, t.wait);

        await t.until(() => !global.settings.get_strv('favorite-apps').includes(targetId) &&
            !t.icon(targetId),
        'dragging out to unpin the app');
    } finally {
        pointer.run_dispose();
        global.settings.set_strv('favorite-apps', prevFavorites);
    }
}
