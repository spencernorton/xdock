// timeout: 60
// Wheel up/down, 0..100% clamp (never amplify; overamplified only goes down),
// unmute on turn-up, multiple streams moving together, OSD feedback without
// sound samples, and propagation when an app has no stream or mixer is absent.
import Gvc from 'gi://Gvc';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_NORM = 10000;
const STEP = Math.round(MAX_NORM * 0.05);
const APP_A = 'xdock-popup-test-00.desktop';
const APP_B = 'xdock-popup-test-01.desktop';

function makeStream(props = {}) {
    return {
        application_id: null,
        icon_name: null,
        name: null,
        is_event_stream: false,
        volume: Math.round(MAX_NORM * 0.5),
        is_muted: false,
        pushes: 0,
        muteChanges: [],
        push_volume() {
            this.pushes++;
        },
        change_is_muted(muted) {
            this.is_muted = muted;
            this.muteChanges.push(muted);
        },
        ...props,
    };
}

function makeMixer(streams, state = Gvc.MixerControlState.READY) {
    return {
        state,
        streams,
        get_state() {
            return this.state;
        },
        get_vol_max_norm: () => MAX_NORM,
        get_vol_max_amplified: () => Math.round(MAX_NORM * 1.5),
        get_sink_inputs() {
            return this.streams;
        },
    };
}

export async function run(t) {
    const AppVolume = await t.load('appVolume.js');
    const osdCalls = [];
    const origShowOne = Main.osdWindowManager.showOne;
    const soundPlayer = global.display.get_sound_player();
    const origPlayTheme = soundPlayer.play_from_theme;
    let soundPlayed = 0;

    Main.osdWindowManager.showOne = function (monitorIndex, icon, label, level, maxLevel) {
        osdCalls.push({
            monitorIndex,
            iconName: icon?.get_names?.()[0] ?? null,
            label,
            level,
            maxLevel,
        });
        return origShowOne.call(this, monitorIndex, icon, label, level, maxLevel);
    };
    soundPlayer.play_from_theme = function (...args) {
        soundPlayed++;
        return origPlayTheme.apply(this, args);
    };

    try {
        t.settings.set_boolean('dock-fixed', true);
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');
        t.equal(t.settings.get_string('scroll-action'), 'change-volume',
            'scroll-action defaults to change-volume');
        t.equal(t.settings.get_enum('scroll-action'), 3, 'change-volume enum is 3');

        const iconA = await t.until(() => t.icon(APP_A), 'icon A');
        const streamA = makeStream({application_id: 'xdock-popup-test-00', volume: 5000});
        const mixer = makeMixer([streamA]);
        AppVolume.setMixerControlGetter(() => mixer);

        await t.move(...t.middle(iconA));
        await t.wait(250);

        // 1. Wheel up increases by 5%, wheel down decreases by 5%, OSD matches.
        await t.scroll(-1);
        t.equal(streamA.volume, 5000 + STEP, 'wheel up raises volume by 5%');
        t.equal(streamA.pushes, 1, 'push_volume called once on wheel up');
        t.equal(osdCalls.length, 1, 'OSD shown on wheel up');
        t.equal(osdCalls.at(-1).monitorIndex, iconA.monitorIndex, 'OSD on dock monitor');
        t.equal(osdCalls.at(-1).label, iconA.app.get_name(), 'OSD label is app name');
        t.equal(osdCalls.at(-1).iconName, 'audio-volume-medium-symbolic', 'OSD icon medium at 55%');
        t.check(Math.abs(osdCalls.at(-1).level - 0.55) < 0.001, 'OSD level 0.55');

        await t.scroll(1);
        t.equal(streamA.volume, 5000, 'wheel down lowers volume by 5%');
        t.equal(streamA.pushes, 2, 'push_volume called on wheel down');

        // 2. Clamp at 0% and 100%, never amplify.
        streamA.volume = 300;
        await t.scroll(1);
        t.equal(streamA.volume, 0, 'clamps at 0%');
        t.equal(osdCalls.at(-1).iconName, 'audio-volume-muted-symbolic', 'muted icon at 0%');
        const pushesAtZero = streamA.pushes;
        await t.scroll(1);
        t.equal(streamA.volume, 0, 'stays at 0% on further scroll down');
        t.equal(streamA.pushes, pushesAtZero, 'no redundant push_volume at 0%');

        streamA.volume = 9700;
        await t.scroll(-1);
        t.equal(streamA.volume, MAX_NORM, 'clamps at 100%');
        t.equal(osdCalls.at(-1).iconName, 'audio-volume-high-symbolic', 'high icon at 100%');
        const pushesAtMax = streamA.pushes;
        await t.scroll(-1);
        t.equal(streamA.volume, MAX_NORM, 'never amplifies above 100%');
        t.equal(streamA.pushes, pushesAtMax, 'no push_volume when already at 100%');

        // 3. Stream already above 100% only goes down.
        streamA.volume = 12000;
        const pushesOver = streamA.pushes;
        await t.scroll(-1);
        t.equal(streamA.volume, 12000, 'overamplified stream does not increase or jump down on up');
        t.equal(streamA.pushes, pushesOver, 'overamplified up does not push');
        t.equal(osdCalls.at(-1).iconName, 'audio-volume-overamplified-symbolic',
            'overamplified OSD icon');
        await t.scroll(1);
        t.equal(streamA.volume, 12000 - STEP, 'overamplified stream steps down by 5%');

        // 4. Turning up unmutes; turning down keeps muted.
        streamA.volume = 2000;
        streamA.is_muted = true;
        streamA.muteChanges = [];
        await t.scroll(1);
        t.equal(streamA.is_muted, true, 'turning down does not unmute');
        t.equal(streamA.volume, 2000 - STEP, 'turning down still reduces volume');
        t.equal(osdCalls.at(-1).iconName, 'audio-volume-muted-symbolic', 'OSD shows muted');
        t.equal(osdCalls.at(-1).level, 0, 'OSD level 0 while muted');

        await t.scroll(-1);
        t.equal(streamA.is_muted, false, 'turning up unmutes');
        t.equal(streamA.muteChanges.length, 1, 'change_is_muted(false) called');
        t.equal(streamA.volume, 2000, 'turning up raises volume by 5%');
        t.equal(osdCalls.at(-1).iconName, 'audio-volume-low-symbolic', 'OSD low icon at 20%');

        // 5. Two streams of one app move together by the same step.
        const streamA2 = makeStream({application_id: 'xdock-popup-test-00', volume: 6000});
        streamA.volume = 3000;
        mixer.streams = [streamA, streamA2];
        await t.scroll(-1);
        t.equal(streamA.volume, 3000 + STEP, 'first stream raised by 5%');
        t.equal(streamA2.volume, 6000 + STEP, 'second stream raised by same 5%');

        // 6. No stream, mixer not ready, and mixer gone all propagate to parent.
        const iconB = await t.until(() => t.icon(APP_B), 'icon B');
        let propagated = 0;
        const propId = t.dock.dash._scrollView.connect('scroll-event', () => {
            propagated++;
        });
        try {
            await t.move(...t.middle(iconB));
            await t.wait(250);
            await t.scroll(-1);
            t.check(propagated > 0, 'scroll on app without stream propagates to dock scrollview');

            await t.move(...t.middle(iconA));
            await t.wait(250);
            const volBeforeNotReady = streamA.volume;
            propagated = 0;
            mixer.state = Gvc.MixerControlState.CONNECTING;
            await t.scroll(-1);
            t.equal(streamA.volume, volBeforeNotReady, 'mixer not ready does not change volume');
            t.check(propagated > 0, 'mixer not ready propagates scroll');

            propagated = 0;
            AppVolume.setMixerControlGetter(() => null);
            await t.scroll(-1);
            t.equal(streamA.volume, volBeforeNotReady, 'missing mixer does not change volume');
            t.check(propagated > 0, 'missing mixer propagates scroll');

            // 7. Switching scroll-action to do-nothing disables volume scrolling.
            mixer.state = Gvc.MixerControlState.READY;
            AppVolume.setMixerControlGetter(() => mixer);
            t.settings.set_string('scroll-action', 'do-nothing');
            await t.wait(250);
            await t.scroll(-1);
            t.equal(streamA.volume, volBeforeNotReady, 'do-nothing leaves volume unchanged');
        } finally {
            t.dock.dash._scrollView.disconnect(propId);
        }

        t.equal(soundPlayed, 0, 'no sound sample played');
    } finally {
        AppVolume.setMixerControlGetter(null);
        Main.osdWindowManager.showOne = origShowOne;
        soundPlayer.play_from_theme = origPlayTheme;
    }
}
