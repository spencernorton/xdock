import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// An add-on that restyles all menus must not dim the launcher.
async function checkForeground(t, launcher) {
    const [file, stream] = Gio.File.new_tmp('XXXXXX.css');
    stream.close(null);
    file.replace_contents(`.check-restyled .popup-menu .popup-menu-item:insensitive,
        .check-restyled .popup-menu .popup-inactive-menu-item:insensitive { color: rgba(255, 255, 255, 0.5); }`,
    null, false, Gio.FileCreateFlags.NONE, null);
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    theme.load_stylesheet(file);
    Main.uiGroup.add_style_class_name('check-restyled');
    await t.wait(100);
    const alpha = actor => actor.get_theme_node().get_foreground_color().alpha;
    t.equal(alpha(launcher._visibleButtons[0]._content.name), alpha(launcher._menu.box),
        'the strength of a caption');
    Main.uiGroup.remove_style_class_name('check-restyled');
    theme.unload_stylesheet(file);
    file.delete(null);
}

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    t.settings.set_int('launcher-grid-width', 432);
    t.settings.set_int('launcher-grid-height', 160);
    const favorites = Array.from({length: 7}, (_, i) => `xdock-popup-test-0${6 - i}.desktop`);
    global.settings.set_strv('favorite-apps', favorites);
    const {launcher} = t;
    const running = await t.window('xdock-popup-test-09');
    await t.until(() => t.icon('xdock-popup-test-09.desktop')?.running, 'running application');
    const usage = Shell.AppUsage.get_default();
    usage.get_most_used = () => ['08', '09', '01'].map(n =>
        Shell.AppSystem.get_default().lookup_app(`xdock-popup-test-${n}.desktop`));
    t.check(launcher.open(t.dock.dash.showAppsButton), 'open short Home');
    await t.wait(400);
    const ids = () => launcher._visibleButtons.map(b => b.app.get_id());
    const headings = () => launcher._grid.get_children()
        .filter(c => c.accessible_role === Atk.Role.HEADING).map(c => c.text);
    t.equal(ids(), [...favorites.slice(0, 5), 'xdock-popup-test-09.desktop', 'xdock-popup-test-08.desktop'],
        'one row reserved for Recent, running before usage, hidden pins excluded');
    await checkForeground(t, launcher);
    const {vadjustment} = launcher._scrollView;
    t.check(vadjustment.upper <= vadjustment.page_size, 'even the shortest Home cannot scroll');
    await t.key(Clutter.KEY_Down);
    await t.key(Clutter.KEY_Down);
    t.check(launcher._visibleButtons[5].has_key_focus(), 'down to Recent');
    await t.key(Clutter.KEY_Up);
    t.check(launcher._visibleButtons[0].has_key_focus(), 'up to Pinned');
    t.settings.set_int('launcher-grid-height', 420);
    await t.until(() => ids().length === 9, 'room for all pins');
    t.equal(ids().slice(0, 7), favorites, 'extra height goes to Pinned first');
    global.settings.set_strv('favorite-apps', []);
    await t.until(() => headings().length === 1, 'empty Pinned hidden');
    t.equal(headings(), ['Recent'], 'only Recent');
    launcher.close({animate: false});
    await running.close();
    usage.get_most_used = () => [];
    global.settings.set_strv('favorite-apps', favorites);
    await t.wait(300);
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    t.equal(headings(), ['Pinned'], 'empty Recent hidden');
    t.equal(ids(), favorites, 'no catalog filler');
    const labels = [...launcher._results._headings.values()];
    let destroyed = 0;
    labels.forEach(label => label.connect('destroy', () => destroyed++));
    await t.type('po');
    t.equal(headings(), [], 'no headings in a search');
    launcher.close({animate: false});
    await t.wait(300);
    launcher._destroyMenu();
    t.equal(destroyed, labels.length, 'headings go with the menu');
}
