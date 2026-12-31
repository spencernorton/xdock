// Launch the real XDock preferences window in a standalone GJS process against
// the headless Wayland compositor and verify it opens without error.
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

app.connect('activate', () => {
    try {
        const prefs = new XDockPreferences(metadata);
        ExtensionPreferences.lookupByUUID = uuid => (uuid === metadata.uuid ? prefs : null);
        const window = new Adw.PreferencesWindow({
            application: app,
            title: 'XDock Preferences Check',
        });
        prefs.fillPreferencesWindow(window);

        const pages = [];
        const stack = window.get_visible_page();
        if (stack)
            pages.push(stack);
        // Count all added pages via the PreferencesWindow's first visible page
        // plus standard page lookup on the widget tree.
        const countPages = widget => {
            if (widget instanceof Adw.PreferencesPage)
                openedPages++;
            for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
                countPages(child);
        };
        countPages(window);
        if (openedPages < 4)
            throw new Error(`expected at least 4 preferences pages, found ${openedPages}`);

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
