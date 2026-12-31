// timeout: 60
// Stream matching priority (application.id > icon/StartupWMClass > name),
// real-world Brave + web app, Discord, Spotify, Firefox, Steam game examples,
// ambiguous streams belonging to neither app, and event streams ignored.
import Gio from 'gi://Gio';
import Gvc from 'gi://Gvc';

const MAX_NORM = 10000;
const STEP = 500;

function makeStream(props = {}) {
    return {
        application_id: null,
        icon_name: null,
        name: null,
        is_event_stream: false,
        volume: 5000,
        is_muted: false,
        push_volume() {},
        change_is_muted(muted) {
            this.is_muted = muted;
        },
        ...props,
    };
}

export async function run(t) {
    const AppVolume = await t.load('appVolume.js');
    const shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
    const origFavs = shellSettings.get_strv('favorite-apps');
    const streams = [];
    const mixer = {
        get_state: () => Gvc.MixerControlState.READY,
        get_vol_max_norm: () => MAX_NORM,
        get_vol_max_amplified: () => Math.round(MAX_NORM * 1.5),
        get_sink_inputs: () => streams,
    };
    AppVolume.setMixerControlGetter(() => mixer);

    const scrollIcon = async id => {
        const icon = await t.until(() => t.icon(id), `icon ${id}`);
        await t.move(...t.middle(icon));
        await t.wait(250);
        await t.scroll(-1);
    };

    try {
        t.settings.set_boolean('dock-fixed', true);
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');

        shellSettings.set_strv('favorite-apps', [
            'brave-browser.desktop',
            'brave-webapp-ytm.desktop',
            'discord.desktop',
            'spotify.desktop',
            'firefox.desktop',
            'steam_app_12345.desktop',
            'ambig-a.desktop',
            'ambig-b.desktop',
        ]);
        await t.until(() => t.icon('ambig-b.desktop'), 'custom test apps pinned');

        // Rule 1: application.id matches desktop id without .desktop.
        const firefoxStream = makeStream({
            application_id: 'firefox',
            icon_name: 'shared-audio-icon',
            name: 'Ambig A',
        });
        // Rule 2: Discord voice engine matched by icon_name (case-insensitive).
        const discordStream = makeStream({
            icon_name: 'DISCORD',
            name: 'WEBRTC VoiceEngine',
        });
        // Rule 2: Spotify matched by StartupWMClass (case-insensitive).
        const spotifyStream = makeStream({
            icon_name: 'spotify',
            name: 'Playback',
        });
        // Rule 3: Steam game matched by application name (case-insensitive).
        const steamStream = makeStream({
            name: 'hades',
        });
        // Brave stream (name 'Brave', icon 'brave-browser') belongs to Brave, never web app.
        const braveStream = makeStream({
            icon_name: 'brave-browser',
            name: 'Brave',
        });
        // Ambiguous at Rule 2 (shared-audio-icon fits both ambig-a and ambig-b): belongs to neither
        // even though its name matches Ambig A at Rule 3.
        const ambigStream = makeStream({
            icon_name: 'shared-audio-icon',
            name: 'Ambig A',
        });
        // Event stream with exact application.id must be ignored.
        const eventStream = makeStream({
            application_id: 'firefox',
            is_event_stream: true,
        });

        streams.push(
            firefoxStream, discordStream, spotifyStream, steamStream,
            braveStream, ambigStream, eventStream
        );

        await scrollIcon('firefox.desktop');
        t.equal(firefoxStream.volume, 5000 + STEP, 'Rule 1 application.id matches Firefox');
        t.equal(eventStream.volume, 5000, 'event stream is ignored');
        t.equal(ambigStream.volume, 5000, 'unrelated stream untouched');

        await scrollIcon('discord.desktop');
        t.equal(discordStream.volume, 5000 + STEP,
            'Rule 2 icon_name matches Discord WEBRTC VoiceEngine');

        await scrollIcon('spotify.desktop');
        t.equal(spotifyStream.volume, 5000 + STEP, 'Rule 2 StartupWMClass matches Spotify');

        await scrollIcon('steam_app_12345.desktop');
        t.equal(steamStream.volume, 5000 + STEP, 'Rule 3 name matches Steam game');

        await scrollIcon('brave-webapp-ytm.desktop');
        t.equal(braveStream.volume, 5000, 'Brave stream does not follow Brave web app icon');

        await scrollIcon('brave-browser.desktop');
        t.equal(braveStream.volume, 5000 + STEP, 'Brave stream matches Brave browser icon');

        // A stream that names an installed app is that app's, on the dock or not.
        const strangerStream = makeStream({application_id: 'xdock-popup-test-05', name: 'Ambig A'});
        streams.push(strangerStream);
        await scrollIcon('ambig-a.desktop');
        t.equal(strangerStream.volume, 5000, 'stream of an app that is not on the dock');
        await scrollIcon('ambig-b.desktop');
        t.equal(ambigStream.volume, 5000,
            'ambiguous stream at better rule belongs to neither app');

        // Even with Brave browser absent from the dock, Brave stream must not match web app.
        shellSettings.set_strv('favorite-apps', ['brave-webapp-ytm.desktop']);
        await t.until(() => !t.icon('brave-browser.desktop') && t.icon('brave-webapp-ytm.desktop'),
            'only web app pinned');
        const braveVolBefore = braveStream.volume;
        await scrollIcon('brave-webapp-ytm.desktop');
        t.equal(braveStream.volume, braveVolBefore,
            'Brave stream still does not follow web app when Brave browser is absent');
    } finally {
        AppVolume.setMixerControlGetter(null);
        shellSettings.set_strv('favorite-apps', origFavs);
    }
}
