// An app of its own on the bus that shows a counter, progress and a quicklist.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The least a quicklist needs, so that libdbusmenu reads a menu from it.
export const QUICKLIST_PATH = '/org/example/Quicklist';
const QUICKLIST = `<node><interface name="com.canonical.dbusmenu">
  <property name="Version" type="u" access="read"/>
  <property name="Status" type="s" access="read"/>
  <method name="GetLayout">
    <arg type="i" direction="in"/><arg type="i" direction="in"/><arg type="as" direction="in"/>
    <arg type="u" direction="out"/><arg type="(ia{sv}av)" direction="out"/>
  </method>
  <method name="GetGroupProperties">
    <arg type="ai" direction="in"/><arg type="as" direction="in"/><arg type="a(ia{sv})" direction="out"/>
  </method>
</interface></node>`;

export function openBusClient() {
    return Gio.DBusConnection.new_for_address_sync(
        GLib.getenv('DBUS_SESSION_BUS_ADDRESS'),
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
        Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null, null);
}

export function exportQuicklist(publisher, path = QUICKLIST_PATH) {
    const item = new GLib.Variant('(ia{sv}av)', [1, {label: new GLib.Variant('s', 'Action')}, []]);
    Gio.DBusExportedObject.wrapJSObject(QUICKLIST, {
        Version: 3,
        Status: 'normal',
        GetLayoutAsync: (_args, call) => call.return_value(new GLib.Variant('(u(ia{sv}av))',
            [1, [0, {'children-display': new GLib.Variant('s', 'submenu')}, [item]]])),
        GetGroupPropertiesAsync: (_args, call) =>
            call.return_value(new GLib.Variant('(a(ia{sv}))', [[]])),
    }).export(publisher, path);
}
