import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const A = 'xdock-popup-test-00';
export const B = 'xdock-popup-test-01';
export const scope = 'app-gnome-xdock\\x2dpopup\\x2dtest\\x2d00-123.scope';
export const service = 'app-xdock\\x2dpopup\\x2dtest\\x2d01\x40autostart.service';
export const STOP = 'Stop Running in Background';

class StandIn {
    constructor(name, path, xml) {
        this.bus = Gio.DBusConnection.new_for_address_sync(GLib.getenv('DBUS_SESSION_BUS_ADDRESS'),
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
        this.object = Gio.DBusExportedObject.wrapJSObject(`<node>${xml}</node>`, this);
        this.object.export(this.bus, path);
        this.owner = Gio.bus_own_name_on_connection(this.bus, name, Gio.BusNameOwnerFlags.NONE, null, null);
    }

    close() {
        Gio.bus_unown_name(this.owner);
        this.object.unexport();
        this.bus.close_sync(null);
    }
}

export class Manager extends StandIn {
    constructor(...names) {
        super('org.freedesktop.systemd1', '/org/freedesktop/systemd1', `
            <interface name="org.freedesktop.systemd1.Manager">
                <method name="Subscribe"/><method name="Unsubscribe"/>
                <method name="ListUnitsByPatterns">
                    <arg type="as"/><arg type="as"/><arg type="a(ssssssouso)" direction="out"/>
                </method>
                <method name="StopUnit"><arg type="s"/><arg type="s"/><arg type="o" direction="out"/></method>
                <method name="GetUnitByPID"><arg type="u"/><arg type="o" direction="out"/></method>
                <signal name="UnitNew"><arg type="s"/><arg type="o"/></signal>
                <signal name="UnitRemoved"><arg type="s"/><arg type="o"/></signal>
                <signal name="Reloading"><arg type="b"/></signal>
            </interface>`);
        this.names = new Set(names);
        this.stops = [];
        this.subscriptions = 0;
        this.lists = 0;
        this.pids = [];
        this.windowUnit = '/unrelated';
        this.deserted = false;
    }

    Subscribe() {
        this.subscriptions++;
    }

    Unsubscribe() {
        this.subscriptions--;
    }

    ListUnitsByPatterns() {
        this.lists++;
        return [...this.names].map(name =>
            [name, '', 'loaded', 'active', 'running', '', this.path(name), 0, '', '/']);
    }

    GetUnitByPIDAsync([pid], invocation) {
        const started = [...this.names].find(name => name.endsWith(`-${pid}.scope`));
        if (!started)
            this.pids.push(pid);
        const unit = started && !this.deserted ? this.path(started) : this.windowUnit;
        if (unit === null)
            invocation.return_dbus_error('org.freedesktop.systemd1.NoUnitForPID', 'Unknown PID');
        else if (!unit)
            invocation.return_dbus_error('org.freedesktop.DBus.Error.Failed', 'No answer');
        else
            invocation.return_value(new GLib.Variant('(o)', [unit]));
    }

    StopUnit(name, mode) {
        this.stops.push([name, mode]);
        return '/job';
    }

    path(name) {
        return `/unit/${name.replace(/[^a-z0-9]/gi, '_')}`;
    }

    state(name, state) {
        this.bus.emit_signal(null, this.path(name), 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
            new GLib.Variant('(sa{sv}as)', ['org.freedesktop.systemd1.Unit',
                {ActiveState: new GLib.Variant('s', state)}, []]));
    }

    // As for a unit that somebody only asked about.
    load(name) {
        this.object.emit_signal('UnitNew', new GLib.Variant('(so)', [name, this.path(name)]));
    }

    // As for `systemctl --user daemon-reload`.
    reload() {
        this.object.emit_signal('Reloading', new GLib.Variant('(b)', [true]));
        for (const name of this.names) {
            this.object.emit_signal('UnitRemoved', new GLib.Variant('(so)', [name, this.path(name)]));
            this.load(name);
        }
        this.object.emit_signal('Reloading', new GLib.Variant('(b)', [false]));
    }

    change(name, present) {
        if (present)
            this.names.add(name);
        else
            this.names.delete(name);
        if (this.subscriptions) {
            this.object.emit_signal(present ? 'UnitNew' : 'UnitRemoved',
                new GLib.Variant('(so)', [name, this.path(name)]));
            if (present && name.endsWith('.service'))
                this.state(name, 'active');
        }
    }
}

export class Monitor extends StandIn {
    constructor(...ids) {
        super('org.freedesktop.background.Monitor', '/org/freedesktop/background/monitor', `
            <interface name="org.freedesktop.background.Monitor">
                <property name="BackgroundApps" type="aa{sv}" access="read"/>
            </interface>`);
        this.ids = ids;
    }

    get BackgroundApps() {
        return this.ids.map(id => ({app_id: new GLib.Variant('s', id)}));
    }

    change(...ids) {
        this.ids = ids;
        this.object.emit_property_changed('BackgroundApps', new GLib.Variant('aa{sv}', this.BackgroundApps));
    }
}

export function stopItem(icon) {
    return icon._menu._getMenuItems().find(item => item.visible && item.label?.text === STOP);
}
