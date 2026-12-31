// timeout: 60
// Touchpad smooth scrolling with natural-scroll inversion, sideways and
// diagonal gesture rejection, gesture starting beside the icon, moving across
// icons, and disabling XDock while a gesture is running.
import Clutter from 'gi://Clutter';
import Gvc from 'gi://Gvc';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_NORM = 10000;
const APP_A = 'xdock-popup-test-00.desktop';
const APP_B = 'xdock-popup-test-01.desktop';

function makeStream(applicationId, volume = 5000) {
    return {
        application_id: applicationId,
        icon_name: null,
        name: null,
        is_event_stream: false,
        volume,
        is_muted: false,
        push_volume() {},
        change_is_muted(muted) {
            this.is_muted = muted;
        },
    };
}

function makeMixer(streams) {
    return {
        get_state: () => Gvc.MixerControlState.READY,
        get_vol_max_norm: () => MAX_NORM,
        get_vol_max_amplified: () => Math.round(MAX_NORM * 1.5),
        get_sink_inputs: () => streams,
    };
}

export async function run(t) {
    const AppVolume = await t.load('appVolume.js');
    const streamA = makeStream('xdock-popup-test-00', 5000);
    const streamB = makeStream('xdock-popup-test-01', 5000);
    const mixer = makeMixer([streamA, streamB]);
    AppVolume.setMixerControlGetter(() => mixer);

    try {
        t.settings.set_boolean('dock-fixed', true);
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');

        const iconA = await t.until(() => t.icon(APP_A), 'icon A');
        const iconB = await t.until(() => t.icon(APP_B), 'icon B');

        // 1. Touchpad smooth scroll: up is louder, down is quieter, comparable to wheel.
        await t.move(...t.middle(iconA));
        await t.wait(250);
        await t.smooth(0, -10);
        const afterSmoothUp = streamA.volume;
        t.check(afterSmoothUp > 5000, `smooth swipe up raises volume (got ${afterSmoothUp})`);
        const smoothStep = afterSmoothUp - 5000;
        await t.smooth(0, 10);
        t.equal(streamA.volume, 5000, 'smooth swipe down reverses smooth swipe up');

        // Natural scrolling (Clutter.ScrollFlags.INVERTED): positive dy = physical up = louder.
        await t.wait(250);
        const fakeInverted = (dx, dy) => ({
            get_flags: () => Clutter.EventFlags.NONE,
            get_scroll_direction: () => Clutter.ScrollDirection.SMOOTH,
            get_scroll_delta: () => [dx, dy],
            get_scroll_flags: () => Clutter.ScrollFlags.INVERTED,
        });
        const resUp = AppVolume.handleIconScroll(iconA, fakeInverted(0, 1));
        t.equal(resUp, Clutter.EVENT_STOP, 'inverted smooth up stops event');
        t.equal(streamA.volume, 5500, 'inverted smooth positive dy raises volume by 5%');
        t.check(Math.abs(smoothStep - 500) <= 50,
            `10px touchpad travel matches 1 wheel click 5% (got ${smoothStep})`);
        AppVolume.handleIconScroll(iconA, fakeInverted(0, -1));
        t.equal(streamA.volume, 5000, 'inverted smooth negative dy lowers volume by 5%');

        // A finger that turns sideways on the way changes nothing any more.
        await t.wait(250);
        await t.smooth(0, -10);
        const beforeTurn = streamA.volume;
        t.check(beforeTurn > 5000, 'the gesture began upwards');
        await t.smooth(40, -10);
        t.equal(streamA.volume, beforeTurn, 'the sideways part of a gesture is ignored');
        // Lifted, the finger begins a new gesture at once.
        await t.smooth(0, 0, Clutter.ScrollFinishFlags.HORIZONTAL | Clutter.ScrollFinishFlags.VERTICAL);
        await t.smooth(40, 0);
        await t.smooth(0, 10);
        t.equal(streamA.volume, beforeTurn, 'a new sideways gesture stays ignored');
        streamA.volume = 5000;

        // 2. Sideways and diagonal gestures never change volume, even if they curve vertical.
        await t.wait(250);
        await t.smooth(10, 0);
        await t.smooth(0, -10);
        t.equal(streamA.volume, 5000, 'sideways gesture curving vertical stays ignored');

        await t.wait(250);
        await t.smooth(8, -10);
        await t.smooth(0, -10);
        t.equal(streamA.volume, 5000, 'diagonal/unclear gesture stays ignored');

        await t.wait(250);
        await t.scroll(1, Clutter.ScrollDirection.LEFT);
        t.equal(streamA.volume, 5000, 'discrete horizontal scroll ignored');

        // 3. Gesture that starts beside the icon stays ignored past 200 ms without a pause.
        const [ax, ay] = t.middle(iconA);
        await t.move(ax, Math.max(20, ay - 200));
        await t.wait(250);
        await t.smooth(0, -10);
        await t.move(ax, ay);
        // Keep events < 200 ms apart for > 300 ms (past the 200 ms hover dwell).
        for (let i = 0; i < 10; i++) {
            // eslint-disable-next-line no-await-in-loop -- ordered gesture events
            await t.smooth(0, -10);
        }
        t.equal(streamA.volume, 5000,
            'gesture starting beside icon stays ignored while continuous');

        // After a >= 200 ms pause on the icon, scrolling counts again.
        await t.wait(250);
        await t.scroll(-1);
        t.equal(streamA.volume, 5500, 'scroll counts after 200 ms pause');

        // 4. Moving from icon A to icon B mid-gesture never changes icon B.
        await t.wait(250);
        await t.smooth(0, -10);
        t.check(streamA.volume > 5500, 'active gesture started on icon A');
        await t.move(...t.middle(iconB));
        for (let i = 0; i < 10; i++) {
            // eslint-disable-next-line no-await-in-loop -- ordered gesture events
            await t.smooth(0, -10);
        }
        t.equal(streamB.volume, 5000, 'moving from icon A to icon B mid-gesture ignores icon B');

        // Sweeping quickly onto icon A without resting 200 ms changes nothing.
        await t.wait(250);
        const volABeforeSweep = streamA.volume;
        await t.move(...t.middle(iconA));
        await t.scroll(-1);
        t.equal(streamA.volume, volABeforeSweep, 'immediate scroll before 200 ms dwell ignored');

        // 5. Disable while a gesture runs cleans up and re-enable works cleanly.
        await t.wait(250);
        await t.smooth(0, -10);
        const volBeforeDisable = streamA.volume;
        t.check(volBeforeDisable > volABeforeSweep, 'gesture running before disable');

        Main.extensionManager.disableExtension(t.extension.uuid);
        await t.until(() => !t.manager, 'XDock disabled');
        // Right after disable (within 200 ms), stale gesture state must be cleared.
        AppVolume.handleIconScroll(iconA, {
            get_flags: () => Clutter.EventFlags.NONE,
            get_scroll_direction: () => Clutter.ScrollDirection.UP,
        });
        t.equal(streamA.volume, volBeforeDisable,
            'disable mid-gesture clears active gesture state immediately');
        Main.extensionManager.enableExtension(t.extension.uuid);
        await t.until(() => t.dock?.getDockState() === 2, 'XDock re-enabled');

        const newIconA = await t.until(() => t.icon(APP_A), 're-created icon A');
        await t.move(...t.middle(newIconA));
        await t.scroll(-1);
        t.equal(streamA.volume, volBeforeDisable,
            'stale gesture cleared on disable (no dwell yet after re-enable)');
        await t.wait(250);
        await t.scroll(-1);
        t.equal(streamA.volume, volBeforeDisable + 500,
            'scrolling works again after re-enable and dwell');
    } finally {
        AppVolume.setMixerControlGetter(null);
        if (!t.manager) {
            Main.extensionManager.enableExtension(t.extension.uuid);
            await t.until(() => t.dock, 'XDock restored');
        }
    }
}
