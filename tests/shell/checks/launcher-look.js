import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

async function picture(launcher, name) {
    const out = GLib.getenv('XDOCK_CHECK_OUT');
    const file = Gio.File.new_for_path(`${out}/${name}.png`);
    const stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    try {
        const {x, y, width, height} = launcher._resizeSurface();
        await new Shell.Screenshot().screenshot_area(Math.floor(x), Math.floor(y),
            Math.ceil(width), Math.ceil(height), stream);
    } finally {
        stream.close(null);
    }
}

function luminance(color) {
    const [r, g, b] = [color.red, color.green, color.blue].map(channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function checkContrast(t, row) {
    const [x] = row.get_transformed_position();
    const [, y] = t.middle(row);
    const [background] = await new Shell.Screenshot().pick_color(Math.round(x + 6), Math.round(y));
    const foreground = row.get_theme_node().get_foreground_color();
    const a = luminance(foreground);
    const b = luminance(background);
    const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    t.check(foreground.alpha === 255 && contrast >= 4.5, `${row.label} contrast ${contrast}`);
}

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    const id = n => `xdock-popup-test-0${n}.desktop`;
    const favorites = [0, 1, 2, 3, 4].map(id);
    global.settings.set_strv('favorite-apps', favorites);
    const usage = Shell.AppUsage.get_default();
    const recent = [5, 6, 7, 8, 9].map(id);
    usage.get_most_used = () => favorites.concat(recent)
        .map(key => Shell.AppSystem.get_default().lookup_app(key));
    const drawers = ['Games', 'Utilities', 'Server', 'Adobe', 'Office'];
    drawers.forEach(name => launcher._drawers.create(name));
    const actions = SystemActions.getDefault();
    let activated = null;
    actions.getMatchingActions = () => ['test-lock'];
    actions.getName = () => 'Lock Screen';
    actions.getIconName = () => 'system-lock-screen-symbolic';
    actions.activateAction = action => (activated = action);

    const open = async () => {
        t.check(launcher.open(t.dock.dash.showAppsButton), 'open launcher');
        await t.wait(350);
        const rows = launcher._drawerList.get_children();
        t.equal(rows.map(row => row.label), ['Home', ...drawers, 'All Apps'], 'sidebar order');
        t.check(!rows[0]._draggable && !rows.at(-1)._draggable, 'only folders can move');
        t.check(rows[0].has_style_class_name('selected'), 'open on Home');
        const titles = launcher._grid.get_children().filter(child =>
            child.accessible_role === Atk.Role.HEADING);
        t.equal(titles.map(title => title.text), ['Pinned', 'Recent'], 'section headings');
        t.equal(launcher._visibleButtons.map(b => b.app.get_id()), favorites.concat(recent),
            'dock order and usage without duplicates');
        t.check(!launcher._scrollView.vscrollbar_visible, 'Home fits without scrolling');
        launcher._results.providers._load = () => [{
            id: 'org.gnome.Settings.desktop',
            getInitialResultSet: () => ['lock'],
            getResultMetas: () => [{
                id: 'lock', name: 'Lock Screen',
                createIcon: size => new St.Icon({icon_name: 'preferences-system', icon_size: size}),
            }],
        }];
    };
    await t.move(5, 5);
    await t.wait(350);
    const contrast = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
    const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const mirror = (actor, direction) => {
        actor.set_text_direction(direction);
        actor.get_children().forEach(child => mirror(child, direction));
    };
    const capture = async suffix => {
        await open();
        await picture(launcher, `home-${suffix}`);
        await checkContrast(t, launcher._drawerList.get_first_child());
        await checkContrast(t, launcher._drawerList.get_last_child());
        mirror(launcher._menu.actor, Clutter.TextDirection.RTL);
        launcher._renderResults('');
        await t.wait(250);
        await picture(launcher, `rtl-${suffix}`);
        t.check(t.middle(launcher._visibleButtons[0])[0] > t.middle(launcher._visibleButtons[1])[0],
            'first icon on the right');
        mirror(launcher._menu.actor, Clutter.TextDirection.LTR);
        launcher._renderResults('');
        settings.set_string('color-scheme', 'prefer-dark');
        contrast.set_boolean('high-contrast', true);
        await t.wait(500);
        await picture(launcher, `dark-high-contrast-${suffix}`);
        contrast.set_boolean('high-contrast', false);
        settings.reset('color-scheme');
        await t.wait(400);
        launcher._entry.set_text('lock');
        t.equal(launcher._visibleButtons[0].accessible_name, 'Lock Screen, Action', 'instant action');
        t.check(launcher._visibleButtons.some(b => b.accessible_name === 'Clocks, App'), 'instant app');
        await t.until(() => launcher._visibleButtons.some(b => b._result.kind === 'settings'), 'page');
        await t.wait(150);
        t.equal(launcher._visibleButtons.slice(0, 3).map(b => b.accessible_name),
            ['Lock Screen, Action', 'Lock Screen, Settings page', 'Clocks, App'], 'ranked names');
        t.check(launcher._visibleButtons.every(b => b.accessible_role === Atk.Role.LIST_ITEM),
            'screen reader list items');
        await picture(launcher, `lock-${suffix}`);
        await t.key(Clutter.KEY_Return);
        await t.until(() => activated === 'test-lock' && !launcher.isOpen, 'activate the test action');
        activated = null;
        await open();
        await t.key(Clutter.KEY_Down);
        await t.key(Clutter.KEY_Left);
        t.check(launcher._drawerList.get_first_child().has_key_focus(), 'enter sidebar');
        for (let i = 0; i <= drawers.length; i++)
            // eslint-disable-next-line no-await-in-loop
            await t.key(Clutter.KEY_Down);
        await t.key(Clutter.KEY_Return);
        await t.wait(200);
        t.check(launcher._drawerList.get_last_child().has_style_class_name('selected'), 'All Apps');
        await picture(launcher, `all-${suffix}`);
        const long = launcher._visibleButtons.find(b => b.app.get_id() === 'xdock-popup-test-10.desktop');
        const layout = long._content.name.clutter_text.get_layout();
        t.check(layout.get_line_count() <= 2 && layout.is_ellipsized(), 'two-line ellipsis');
        launcher.close({animate: false});
    };
    await capture('default');
    t.settings.set_int('launcher-grid-width', 432);
    t.settings.set_int('launcher-grid-height', 372);
    await capture('432x372');
    t.equal(launcher._columns, 5, 'five columns at the saved width');
    t.equal(launcher.iconSize, 60, 'full-size icons');
}
