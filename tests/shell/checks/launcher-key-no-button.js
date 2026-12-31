// timeout: 60
// The key opens the launcher although the Applications button is switched off
// or a full-screen window covers a dock that never hides, and Escape goes back to the window.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    global.force_animations = true;
    const {dock} = t;
    t.settings.set_strv('launcher-shortcut', ['<Super>Return']);
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_boolean('autohide-in-fullscreen', false);
    const popup = () => {
        const {box} = t.launcher._menu;
        const [x, y] = box.get_transformed_position();
        const [width, height] = box.get_transformed_size();
        return {middle: Math.round(x + width / 2), bottom: Math.round(y + height)};
    };
    const {window} = await t.window('xdock-popup-test-00', 'A window');
    const press = () => t.key(Clutter.KEY_Return, Clutter.KEY_Super_L);

    t.settings.set_boolean('show-show-apps-button', false);
    await t.until(() => !dock.dash.showAppsButton.mapped, 'the button to go');
    await press();
    await t.until(() => t.launcher.isOpen, 'the launcher without its button');
    await t.wait(500);
    const strip = dock.get_transformed_position()[1];
    t.check(Math.abs(popup().middle - 640) < 40, `in the middle of the dock: ${popup().middle}`);
    t.check(popup().bottom <= strip + 1 && popup().bottom >= strip - 40,
        `right above the dock: ${popup().bottom}, ${strip}`);
    await t.key(Clutter.KEY_Escape);
    await t.until(() => !t.launcher.isOpen, 'the launcher to close');
    await t.until(() => global.display.focus_window === window, 'the window to have the keys');
    t.equal(global.stage.key_focus, null, 'no actor keeps the keys');

    t.settings.set_boolean('show-show-apps-button', true);
    window.make_fullscreen();
    await t.until(() => Main.layoutManager.monitors[0].inFullscreen && !dock.dash.mapped,
        'the full-screen window');
    await press();
    await t.until(() => t.launcher.isOpen, 'the launcher in full screen');
    await t.type('popup');
    await t.until(() => t.launcher._entry.get_text() === 'popup', 'typing at once');
    await t.wait(500);
    const {height} = Main.layoutManager.monitors[0];
    t.check(Math.abs(popup().middle - 640) < 5, `in the middle of the edge: ${popup().middle}`);
    t.check(popup().bottom <= height && popup().bottom >= height - 40,
        `at the edge: ${popup().bottom}, ${height}`);
    await press();
    await t.until(() => !t.launcher.isOpen, 'the launcher to close again');
    t.equal(global.stage.key_focus, null, 'no actor keeps the keys in full screen');
    t.check(!Main.overview.visible, 'no overview');

    window.unmake_fullscreen();
    await t.until(() => dock.dash.showAppsButton.mapped, 'the dock again');
    await press();
    await t.until(() => t.launcher.isOpen, 'the launcher from its button again');
    t.equal(t.launcher._sourceButton === dock.dash.showAppsButton, true, 'from the button');
}
