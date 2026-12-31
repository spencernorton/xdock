// A plain window for a check: gjs -m client.js APP-ID TITLE WIDTH HEIGHT
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const [appId, title, width, height] = ARGV;
// Without an application id the window carries the program's name, which is
// what the Shell matches against the desktop fixtures.
GLib.set_prgname(appId);
const app = new Gtk.Application();
app.connect('activate', () => new Gtk.ApplicationWindow({
    application: app, title, default_width: Number(width), default_height: Number(height),
}).present());
app.run([]);
