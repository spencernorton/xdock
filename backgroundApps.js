// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {Gio, GLib, Shell} from './dependencies/gi.js';

const MONITOR = 'org.freedesktop.background.Monitor';
const SYSTEMD = 'org.freedesktop.systemd1';
const MANAGER = `${SYSTEMD}.Manager`;
const PATH = '/org/freedesktop/systemd1';

export function unitAppId(name) {
    // Split before unescaping: a literal dash in an ID is encoded as \x2d.
    const match = /^app-(?:[^@-]+-)?([^@-]+)(?:@[^@]+\.service|\.service|-[^@-]+\.scope)$/.exec(name);
    if (!match)
        return null;
    try {
        return decodeURIComponent(match[1].replaceAll('%', '%25').replaceAll('\\x', '%'));
    } catch {
        return null;
    }
}

function call(owner, method, args = null) {
    return Gio.DBus.session.call(owner, PATH, MANAGER, method, args, null,
        Gio.DBusCallFlags.NO_AUTO_START, -1, null);
}

function windowless(app) {
    return app.state !== Shell.AppState.STARTING && app.get_windows().length === 0;
}

export class BackgroundApps {
    constructor() {
        this._icons = new Map();
        this._units = new Map();
        this._flatpaks = new Set();
        this._timeouts = new Set();
        this._generation = 0;
        this._watch = this._windowsId = this._portalId = 0;
    }

    // Until then, and after destroy(), no app runs in the background.
    start() {
        this._tracker = Shell.WindowTracker.get_default();
        this._windowsId = this._tracker.connect('tracked-windows-changed', () => this._sync());
        this._watch = Gio.bus_watch_name(Gio.BusType.SESSION, SYSTEMD, Gio.BusNameWatcherFlags.NONE,
            (_bus, _name, owner) => this._subscribe(owner), () => this._reset());

        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, MONITOR, '/org/freedesktop/background/monitor', MONITOR, null, (_, result) => {
                try {
                    this._portal = Gio.DBusProxy.new_for_bus_finish(result);
                } catch {
                    return;
                }
                if (!this._watch)
                    return;
                const sync = () => {
                    const apps = this._portal.get_cached_property('BackgroundApps')?.deepUnpack() ?? [];
                    this._flatpaks = new Set(apps.map(app => app.app_id.deepUnpack()));
                    this._sync();
                };
                this._portalId = this._portal.connect('g-properties-changed', sync);
                sync();
            });
    }

    async _subscribe(owner) {
        this._owner = owner;
        this._signals = Gio.DBus.session.signal_subscribe(owner, MANAGER, null, PATH, null,
            Gio.DBusSignalFlags.NONE, (_bus, _sender, _path, _iface, signal, args) => {
                // Reading its files again, systemd announces every unit as new.
                if (signal === 'Reloading' && !args.deepUnpack()[0])
                    this._list(owner);
                if (signal !== 'UnitNew' && signal !== 'UnitRemoved')
                    return;
                const [name, path] = args.deepUnpack();
                // A new unit is loaded, not necessarily started. A scope starts
                // with it, a service says so later. Never ask for its state
                // here: that loads a unit which is gone already once more, and
                // announces it once more.
                if (signal === 'UnitRemoved'
                    ? this._units.delete(path) : this._unit(name, path, name.endsWith('.scope')))
                    this._sync();
            });
        // A service can stop and restart without unloading the unit.
        this._states = Gio.DBus.session.signal_subscribe(owner, 'org.freedesktop.DBus.Properties',
            'PropertiesChanged', null, `${SYSTEMD}.Unit`, Gio.DBusSignalFlags.NONE,
            (_bus, _sender, path, _iface, _signal, args) => {
                const unit = this._units.get(path);
                if (!unit)
                    return;
                const state = args.deepUnpack()[1].ActiveState?.deepUnpack();
                if (state && unit.active !== (state === 'active')) {
                    this._unit(unit.name, path, state === 'active');
                    this._sync();
                }
            });

        try {
            await call(owner, 'Subscribe');
            if (this._owner !== owner) {
                call(owner, 'Unsubscribe').catch(() => {});
                return;
            }
            this._subscribed = true;
        } catch (error) {
            // Other Shell components can already be subscribed on this connection.
            if (Gio.DBusError.get_remote_error(error) !== `${SYSTEMD}.AlreadySubscribed`)
                return;
        }
        await this._list(owner);
    }

    async _list(owner) {
        try {
            const result = await call(owner, 'ListUnitsByPatterns',
                new GLib.Variant('(asas)', [[], ['app-*.scope', 'app-*.service']]));
            if (this._owner !== owner)
                return;
            for (const [name, , , state, , , path] of result.deepUnpack()[0])
                this._unit(name, path, state === 'active');
            this._sync();
        } catch {
            // The user manager is optional.
        }
    }

    _unit(name, path, active) {
        const id = unitAppId(name);
        if (!id)
            return false;
        this._units.set(path, {id, name, path, active});
        return true;
    }

    _reset() {
        if (this._signals) {
            Gio.DBus.session.signal_unsubscribe(this._signals);
            Gio.DBus.session.signal_unsubscribe(this._states);
        }
        if (this._subscribed)
            call(this._owner, 'Unsubscribe').catch(() => {});
        this._owner = this._signals = this._subscribed = null;
        this._units.clear();
        this._sync();
    }

    watch(icon) {
        this._icons.set(icon, 0);
        icon.connect('destroy', () => {
            this._cancel(icon);
            this._icons.delete(icon);
        });
        for (const signal of ['windows-changed', 'notify::state'])
            icon._signalsHandler.add(icon.app, signal, () => this._sync());
        this._sync();
    }

    _cancel(icon) {
        const source = this._icons.get(icon);
        if (source) {
            GLib.source_remove(source);
            this._icons.set(icon, 0);
        }
    }

    _candidate(app) {
        const id = app.get_id().replace(/\.desktop$/, '');
        const flatpak = this._flatpaks.has(id);
        const units = [...this._units.values()].filter(unit => unit.id === id && unit.active);
        if (!flatpak && (!units.length || app.appInfo?.get_string('X-Flatpak')))
            return null;
        return {id, flatpak, units};
    }

    async _unitOf(pid) {
        if (pid <= 0)
            throw new Error('Unknown process');
        try {
            const result = await call(this._owner, 'GetUnitByPID', new GLib.Variant('(u)', [pid]));
            return result.deepUnpack()[0];
        } catch (error) {
            if (Gio.DBusError.get_remote_error(error) === `${SYSTEMD}.NoUnitForPID`)
                return null;
            throw error;
        }
    }

    // The units that cannot be called a background app of their own, or null
    // when that cannot be told.
    async _occupied(candidates) {
        if (!this._owner)
            return new Set();
        // A browser can own a web app's windows even when Shell lists none for it.
        const pids = new Set(global.display.list_all_windows().map(w => w.get_pid()));
        const occupied = Promise.all([...pids].map(pid => this._unitOf(pid)));
        // The Shell names a scope after the process it started. A web app hands
        // over to a browser that runs already, and only a helper stays behind.
        // Flatpak and others put a number of their own there.
        const units = [...candidates].flatMap(candidate => candidate.units);
        const deserted = Promise.all(units.map(async ({name, path}) => {
            const pid = /^app-gnome-.*-(\d+)\.scope$/.exec(name)?.[1];
            return pid && await this._unitOf(Number(pid)) !== path ? path : null;
        }));
        try {
            return new Set((await Promise.all([occupied, deserted])).flat());
        } catch {
            return null;
        }
    }

    async _sync() {
        const generation = ++this._generation;
        // WindowTracker and the app both announce the same window change.
        await Promise.resolve();
        if (generation !== this._generation)
            return;
        const candidates = new Map();
        for (const icon of this._icons.keys()) {
            const candidate = windowless(icon.app) && this._candidate(icon.app);
            if (candidate)
                candidates.set(icon, candidate);
            else
                this._set(icon, false);
        }
        if (!candidates.size)
            return;

        const occupied = await this._occupied(candidates.values());
        if (generation !== this._generation)
            return;
        for (const [icon, {units}] of candidates) {
            if (this._icons.has(icon))
                this._set(icon, occupied && !units.some(unit => occupied.has(unit.path)));
        }
    }

    _set(icon, visible) {
        if (!visible) {
            this._cancel(icon);
            if (icon.backgroundRunning)
                icon.setBackgroundRunning(false);
        } else if (!icon.backgroundRunning && !this._icons.get(icon)) {
            // Give a launch time to map, or a closing process time to exit.
            this._icons.set(icon, GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, 1000, () => {
                this._icons.set(icon, 0);
                if (windowless(icon.app))
                    icon.setBackgroundRunning(true);
            }));
        }
    }

    async stop(icon) {
        const {app} = icon;
        const target = this._candidate(app);
        if (!icon.backgroundRunning || !target)
            return;
        const actions = app.get_action_group();
        if (target.flatpak || actions?.has_action('quit') || actions?.has_action('app.quit')) {
            if (!await this._safe(icon, target))
                return;
            try {
                await app.activate_action('quit', null, 0, -1, null);
                if (!this._watch)
                    return;
                const source = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, 5000, () => {
                    this._timeouts.delete(source);
                    this._fallback(icon, target, target.flatpak).catch(logError);
                });
                this._timeouts.add(source);
                return;
            } catch {
                // A Flatpak need not export a quit action.
            }
        }
        await this._fallback(icon, target, target.flatpak);
    }

    async _fallback(icon, target, killFlatpak) {
        if (!await this._safe(icon, target))
            return;
        if (killFlatpak) {
            Gio.Subprocess.new(['flatpak', 'kill', target.id], Gio.SubprocessFlags.NONE);
            return;
        }
        // A restarted unit can have the same name and object path.
        for (const unit of target.units) {
            if (this._units.get(unit.path) !== unit)
                continue;
            const args = new GLib.Variant('(ss)', [unit.name, 'replace']);
            call(this._owner, 'StopUnit', args).catch(logError);
        }
    }

    async _safe(icon, target) {
        let generation, occupied;
        do {
            // Windows came or went during the answer, so it is out of date.
            ({_generation: generation} = this);
            // eslint-disable-next-line no-await-in-loop -- one try after the other
            occupied = await this._occupied([target]);
        } while (generation !== this._generation);
        if (!occupied || !this._icons.has(icon))
            return false;
        const current = this._candidate(icon.app);
        return icon.backgroundRunning && windowless(icon.app) && current?.flatpak === target.flatpak &&
            current.units.every(unit => !occupied.has(unit.path));
    }

    destroy() {
        if (this._watch)
            Gio.bus_unwatch_name(this._watch);
        if (this._portalId)
            this._portal.disconnect(this._portalId);
        if (this._windowsId)
            this._tracker.disconnect(this._windowsId);
        this._watch = this._windowsId = this._portalId = 0;
        this._flatpaks.clear();
        for (const icon of this._icons.keys())
            this._cancel(icon);
        this._icons.clear();
        for (const source of this._timeouts)
            GLib.source_remove(source);
        this._reset();
    }
}
