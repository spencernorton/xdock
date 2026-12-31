// Launch the real XDock preferences window in a standalone GJS process against
// the headless Wayland compositor and verify that it opens without error and that its rows write their settings.
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const [extensionPath] = ARGV;
if (!extensionPath)
    throw new Error('extension path argument required');

const resource = Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource');
Gio.resources_register(resource);

const metadataFile = Gio.File.new_for_path(`${extensionPath}/metadata.json`);
const [, metadataBytes] = metadataFile.load_contents(null);
const metadata = JSON.parse(new TextDecoder().decode(metadataBytes));
metadata.path = extensionPath;
metadata.dir = Gio.File.new_for_path(extensionPath);

const {ExtensionPreferences} = await import(
    'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js');
const {default: XDockPreferences} = await import(`file://${extensionPath}/prefs.js`);

const app = new Adw.Application({application_id: 'org.xdock.KeepPrefsCheck'});
let failed = null;
let openedPages = 0;

function equal(actual, expected, what) {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

function userValues(settings) {
    return settings.settings_schema.list_keys().map(key =>
        [key, settings.get_user_value(key)?.print(true) ?? null]);
}

// Every row writes exactly its own settings, and follows them.
function checkRows(rows, settings, before) {
    equal([...rows.keys()], [
        'Size', 'Magnification', 'Background Opacity',
        'Position on Screen', 'Show On', 'Hide Automatically',
        'Apps Button', 'Apps Button Opens', 'Scrolling over an Icon',
        'Trash', 'Disks and Drives', 'Notification Badges',
    ], 'rows');

    const read = (...keys) => keys.map(key => settings.get_value(key).recursiveUnpack());
    equal(userValues(settings), before, 'opening the window writes nothing');

    const pick = (title, selected, keys, expected) => {
        rows.get(title).selected = selected;
        equal(read(...keys), expected, `${title} ${selected}`);
    };
    ['change-volume', 'cycle-windows', 'do-nothing'].forEach((action, index) =>
        pick('Scrolling over an Icon', index, ['scroll-action'], [action]));
    const hiding = ['dock-fixed', 'autohide', 'intellihide'];
    pick('Hide Automatically', 0, hiding, [true, true, true]);
    pick('Hide Automatically', 2, hiding, [false, true, false]);
    pick('Hide Automatically', 1, hiding, [false, true, true]);
    for (const [values, selected] of [
        [[false, false, false], 0], [[false, true, false], 2], [[true, false, false], 0]]) {
        hiding.forEach((key, index) => settings.set_boolean(key, values[index]));
        equal(rows.get('Hide Automatically').selected, selected, `hiding ${values}`);
        equal(read(...hiding), values, 'reading writes nothing');
    }

    const showOn = ['multi-monitor', 'preferred-monitor', 'preferred-monitor-by-connector'];
    pick('Show On', 1, showOn, [true, -2, 'primary']);
    pick('Show On', 0, showOn, [false, 0, 'primary']);
    const connector = rows.get('Show On').model.get_string(2).split(' - ').at(-1);
    pick('Show On', 2, showOn, [false, -2, connector]);
    pick('Show On', 0, showOn, [false, 0, connector]);
    settings.set_int('preferred-monitor', 1);
    equal(rows.get('Show On').selected_item.string, 'Display 2', 'a display known by number');
    settings.set_boolean('multi-monitor', true);
    const {model} = rows.get('Show On');
    equal(model.get_string(model.get_n_items() - 1), model.get_string(2), 'only while it is the value');
    settings.set_boolean('multi-monitor', false);
    equal(read(...showOn), [false, 1, connector], 'reading writes nothing');

    const position = rows.get('Position on Screen');
    equal(position.model.get_n_items(), 3, 'positions');
    settings.set_string('dock-position', 'TOP');
    equal([position.model.get_n_items(), position.selected], [4, 3], 'Top is the value');
    pick('Position on Screen', 0, ['dock-position'], ['LEFT']);
    equal(position.model.get_n_items(), 3, 'Top is gone');

    const appsButton = ['show-show-apps-button', 'show-apps-at-top'];
    pick('Apps Button', 0, appsButton, [true, true]);
    pick('Apps Button', 2, appsButton, [false, true]);
    pick('Apps Button', 1, appsButton, [true, false]);
    pick('Apps Button Opens', 1, ['show-apps-action'], ['overview']);
    pick('Apps Button Opens', 0, ['show-apps-action'], ['launcher']);

    const find = (widget, type) => {
        if (widget instanceof type)
            return widget;
        for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
            const found = find(child, type);
            if (found)
                return found;
        }
        return null;
    };
    const slide = (title, value, keys, expected) => {
        find(rows.get(title), Gtk.Scale).set_value(value);
        equal(read(...keys), expected, `${title} ${value}`);
    };
    const magnify = ['magnify-icons', 'magnify-max-scale'];
    slide('Size', 72, ['dash-max-icon-size'], [72]);
    slide('Magnification', 1.5, magnify, [true, 1.5]);
    slide('Magnification', 1, magnify, [false, 1.5]);
    slide('Background Opacity', 0.25, ['background-opacity', 'transparency-mode'], [0.25, 'DEFAULT']);
    find(rows.get('Background Opacity'), Gtk.Switch).active = true;
    equal(read('transparency-mode'), ['FIXED'], 'own opacity');

}

app.connect('activate', () => {
    try {
        const prefs = new XDockPreferences(metadata);
        ExtensionPreferences.lookupByUUID = uuid => (uuid === metadata.uuid ? prefs : null);
        const window = new Adw.PreferencesWindow({
            application: app,
            title: 'XDock Preferences Check',
        });
        const settings = prefs.getSettings('org.gnome.shell.extensions.xdock');
        const before = userValues(settings);
        prefs.fillPreferencesWindow(window);

        const rows = new Map();
        const visit = widget => {
            if (widget instanceof Adw.PreferencesPage)
                openedPages++;
            if (widget instanceof Adw.PreferencesRow)
                rows.set(widget.title, widget);
            for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
                visit(child);
        };
        visit(window.get_visible_page());
        if (openedPages !== 1)
            throw new Error(`expected one preferences page, found ${openedPages}`);
        checkRows(rows, settings, before);

        window.connect('map', () => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                window.close();
                return GLib.SOURCE_REMOVE;
            });
        });
        window.present();
    } catch (error) {
        failed = error;
        app.quit();
    }
});

// Safety timeout in case the window never maps.
GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
    failed ??= new Error('preferences window did not map within 15s');
    app.quit();
    return GLib.SOURCE_REMOVE;
});

app.run([]);
if (failed)
    throw failed;
print(`PREFS-OK pages=${openedPages}`);
