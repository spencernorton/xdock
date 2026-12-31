// timeout: 45
// With the keyboard on an icon, plus and minus change the volume of that app,
// and a screen reader hears the new level. Other keys, an app without sound and
// another choice for scrolling leave them alone.
import Clutter from 'gi://Clutter';
import Gvc from 'gi://Gvc';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_NORM = 10000;
const APP = 'xdock-popup-test-00.desktop';
const SILENT_APP = 'xdock-popup-test-01.desktop';

export async function run(t) {
    const AppVolume = await t.load('appVolume.js');
    const stream = {
        application_id: 'xdock-popup-test-00',
        volume: 5000,
        is_muted: false,
        push_volume() {},
        change_is_muted(muted) {
            this.is_muted = muted;
        },
    };
    AppVolume.setMixerControlGetter(() => ({
        get_state: () => Gvc.MixerControlState.READY,
        get_vol_max_norm: () => MAX_NORM,
        get_sink_inputs: () => [stream],
    }));

    try {
        global.settings.set_strv('favorite-apps', [APP, SILENT_APP]);
        t.settings.set_boolean('dock-fixed', true);
        await t.until(() => t.icon(APP)?.mapped && t.icon(SILENT_APP)?.mapped, 'the icons');
        await t.wait(300);
        const heard = [];
        const icon = t.icon(APP);
        icon.get_accessible().connect('notification', (_accessible, text) => heard.push(text));

        // The way there without a pointer: the dock in Ctrl+Alt+Tab, then the arrows.
        const item = Main.ctrlAltTabManager._items.find(({root}) => root === t.dock.dash);
        Main.ctrlAltTabManager.focusGroup(item, global.get_current_time());
        await t.until(() => t.dock.dash.contains(global.stage.key_focus), 'the keyboard on the dock');
        for (let i = 0; i < 6 && global.stage.key_focus !== icon; i++)
            // eslint-disable-next-line no-await-in-loop -- one key after the other
            await t.key(i < 3 ? Clutter.KEY_Left : Clutter.KEY_Right);
        t.equal(global.stage.key_focus === icon, true, 'the keyboard on the icon');

        await t.key(Clutter.KEY_KP_Add);
        t.equal(stream.volume, 5500, 'plus is louder');
        await t.key(Clutter.KEY_minus);
        await t.key(Clutter.KEY_KP_Subtract);
        t.equal(stream.volume, 4500, 'minus is quieter');
        const name = icon.app.get_name();
        t.equal(heard, [`${name}, volume 55%`, `${name}, volume 50%`, `${name}, volume 45%`],
            'what a screen reader hears');

        await t.key(Clutter.KEY_Right);
        t.equal(global.stage.key_focus === t.icon(SILENT_APP), true, 'the arrows still work');
        await t.key(Clutter.KEY_KP_Add);
        t.equal([stream.volume, heard.length], [4500, 3], 'nothing for an app without sound');

        await t.key(Clutter.KEY_Left);
        t.settings.set_string('scroll-action', 'cycle-windows');
        await t.key(Clutter.KEY_KP_Add);
        t.equal(stream.volume, 4500, 'nothing with another choice for scrolling');
    } finally {
        AppVolume.setMixerControlGetter(null);
        await t.key(Clutter.KEY_Escape);
    }
}
