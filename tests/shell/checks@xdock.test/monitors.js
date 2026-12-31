// Live monitor hot-plug (Mutter ScreenCast RecordVirtual over PipeWire) and
// monitor configuration changes (Mutter DisplayConfig ApplyMonitorsConfig).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DISPLAY_CONFIG_BUS = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const SCREENCAST_BUS = 'org.gnome.Mutter.ScreenCast';
const SCREENCAST_PATH = '/org/gnome/Mutter/ScreenCast';
const SCREENCAST_SESSION_IFACE = 'org.gnome.Mutter.ScreenCast.Session';
const SCREENCAST_STREAM_IFACE = 'org.gnome.Mutter.ScreenCast.Stream';
const APPLY_TEMPORARY = 1;

function dbusCall(busName, objectPath, iface, method, params = null) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            busName,
            objectPath,
            iface,
            method,
            params,
            null,
            Gio.DBusCallFlags.NONE,
            10000,
            null,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (error) {
                    reject(error);
                }
            }
        );
    });
}

function getMonitorManager() {
    return global.backend.get_monitor_manager();
}

export function getDockActors() {
    return Main.uiGroup.get_children().filter(actor => actor.name === 'xdockContainer');
}

function dockGeometryValid(actor, monitor) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    const eps = 1.5;
    return width > 0 && height > 0 &&
        x >= monitor.x - eps &&
        y >= monitor.y - eps &&
        x + width <= monitor.x + monitor.width + eps &&
        y + height <= monitor.y + monitor.height + eps;
}

/**
 * Wait until the visible xdockContainer actors match the expected monitor
 * indices, then assert geometry, non-zero size, containment, and uniqueness.
 *
 * @param {object} t check tools
 * @param {number[]} expectedIndices expected Main.layoutManager.monitors indices
 * @param {string} label step description for error messages
 * @param {number} timeout milliseconds
 * @returns {Promise<object[]>} the verified dock actors
 */
export async function verifyDocks(t, expectedIndices, label, timeout = 5000) {
    const expected = [...expectedIndices].sort((a, b) => a - b);

    const checkNow = () => {
        const actors = getDockActors();
        if (actors.length !== expected.length)
            return null;
        const found = [];
        for (const actor of actors) {
            if (!actor.visible || !actor.mapped || actor.opacity < 255)
                return null;
            const [width, height] = actor.get_transformed_size();
            if (width <= 0 || height <= 0)
                return null;
            const index = Main.layoutManager.findIndexForActor(actor);
            const monitor = Main.layoutManager.monitors[index];
            if (!monitor || !dockGeometryValid(actor, monitor))
                return null;
            found.push(index);
        }
        found.sort((a, b) => a - b);
        if (found.length !== expected.length || found.some((idx, i) => idx !== expected[i]))
            return null;
        return actors;
    };

    // A change of monitors can come in two steps, so the docks have to stay right.
    let since = 0;
    await t.until(() => {
        const now = Date.now();
        since = checkNow() ? since || now : 0;
        return since && now - since >= 150;
    }, `docks on monitors [${expected.join(',')}] (${label})`, timeout);

    const actors = getDockActors();
    t.equal(actors.length, expected.length, `${label}: dock count`);
    const seen = new Set();
    for (const actor of actors) {
        const [x, y] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        t.check(width > 0 && height > 0,
            `${label}: dock size must be above zero, got ${width}x${height}`);
        const index = Main.layoutManager.findIndexForActor(actor);
        t.check(!seen.has(index), `${label}: duplicate dock on monitor ${index}`);
        seen.add(index);
        const monitor = Main.layoutManager.monitors[index];
        t.check(!!monitor, `${label}: dock monitor ${index} must exist`);
        t.check(dockGeometryValid(actor, monitor),
            `${label}: dock (${x},${y} ${width}x${height}) outside monitor ${index} ` +
            `(${monitor.x},${monitor.y} ${monitor.width}x${monitor.height})`);
    }
    t.equal([...seen].sort((a, b) => a - b), expected, `${label}: dock monitor indices`);
    return actors;
}

/**
 * Controller for live monitor changes in a headless Shell check.
 *
 * - addVirtual / removeVirtual perform real hot-plug using Mutter ScreenCast
 *   RecordVirtual backed by a private PipeWire + WirePlumber pair and a
 *   per-monitor GStreamer pipewiresrc consumer subprocess.
 * - setPrimary / setEnabled change the active monitor configuration using
 *   Mutter DisplayConfig ApplyMonitorsConfig without unplugging connectors.
 *
 * @param {object} t check tools
 * @returns {object} monitor controller
 */
export function createMonitorController(t) {
    const [modulePath] = GLib.filename_from_uri(import.meta.url);
    const sinkScript = GLib.build_filenamev([GLib.path_get_dirname(modulePath), 'pw-sink.js']);
    let pipewire = null;
    let wireplumber = null;
    const virtuals = new Set();

    async function ensurePipeWire() {
        if (pipewire)
            return;
        const flags = Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE;
        pipewire = Gio.Subprocess.new(['pipewire'], flags);
        wireplumber = Gio.Subprocess.new(['wireplumber'], flags);
        // Wait for PipeWire's socket in XDG_RUNTIME_DIR before opening a ScreenCast session.
        const socketPath = `${GLib.getenv('XDG_RUNTIME_DIR')}/pipewire-0`;
        await t.until(() => GLib.file_test(socketPath, GLib.FileTest.EXISTS),
            'PipeWire socket', 5000);
        await t.wait(400);
    }

    async function getState() {
        const result = await dbusCall(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DISPLAY_CONFIG_BUS,
            'GetCurrentState'
        );
        const [serial, rawMonitors, rawLogical] = result.deepUnpack();
        const monitors = rawMonitors.map(([spec, modes]) => {
            const [connector, vendor, product, serialNo] = spec;
            const current = modes.find(([, , , , , , props]) =>
                props['is-current']?.deepUnpack());
            const preferred = modes.find(([, , , , , , props]) =>
                props['is-preferred']?.deepUnpack());
            const chosen = current ?? preferred ?? modes[0];
            return {
                connector,
                vendor,
                product,
                serialNo,
                enabled: Boolean(current),
                modeId: chosen[0],
                width: chosen[1],
                height: chosen[2],
            };
        });
        const logicalMonitors = rawLogical.map(([x, y, scale, transform, primary, specs]) => ({
            x,
            y,
            scale,
            transform,
            primary,
            connectors: specs.map(s => s[0]),
        }));
        return {serial, monitors, logicalMonitors};
    }

    function indexForConnector(connector) {
        return getMonitorManager().get_monitor_for_connector(connector);
    }

    async function connectorsByIndex() {
        const state = await getState();
        const list = new Array(Main.layoutManager.monitors.length).fill(null);
        for (const mon of state.monitors) {
            const idx = indexForConnector(mon.connector);
            if (idx >= 0 && idx < list.length)
                list[idx] = mon.connector;
        }
        return list;
    }

    async function applyLayout(enabledConnectors, primaryConnector, {scale = 1, transform = 0} = {}) {
        const state = await getState();
        const byName = new Map(state.monitors.map(m => [m.connector, m]));
        const logical = [];
        let nextX = 0;
        for (const connector of enabledConnectors) {
            const mon = byName.get(connector);
            t.check(!!mon, `unknown connector ${connector}`);
            const primary = connector === primaryConnector;
            logical.push([
                nextX,
                0,
                primary ? scale : 1.0,
                primary ? transform : 0,
                primary,
                [[connector, mon.modeId, {}]],
            ]);
            nextX += primary ? Math.round((transform % 2 ? mon.height : mon.width) / scale) : mon.width;
        }
        await dbusCall(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DISPLAY_CONFIG_BUS,
            'ApplyMonitorsConfig',
            new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [
                state.serial,
                APPLY_TEMPORARY,
                logical,
                {},
            ])
        );
        await t.until(
            () => Main.layoutManager.monitors.length === enabledConnectors.length &&
                indexForConnector(primaryConnector) === Main.layoutManager.primaryIndex,
            `DisplayConfig layout [${enabledConnectors.join(',')}] primary=${primaryConnector}`,
            5000
        );
    }

    // The main monitor can also get another scale, or be turned by quarters. Turn
    // only the first monitor: Mutter crashes when one from addVirtual() is turned.
    async function setPrimary(connector, options) {
        const state = await getState();
        const enabled = state.monitors.filter(m => m.enabled).map(m => m.connector);
        t.check(enabled.includes(connector), `cannot make disabled connector ${connector} primary`);
        await applyLayout(enabled, connector, options);
    }

    async function addVirtual({width = 1280, height = 800} = {}) {
        await ensurePipeWire();
        const before = new Set((await getState()).monitors.map(m => m.connector));
        const beforeCount = Main.layoutManager.monitors.length;

        const [sessionPath] = (await dbusCall(
            SCREENCAST_BUS,
            SCREENCAST_PATH,
            SCREENCAST_BUS,
            'CreateSession',
            new GLib.Variant('(a{sv})', [{}])
        )).deepUnpack();

        const [streamPath] = (await dbusCall(
            SCREENCAST_BUS,
            sessionPath,
            SCREENCAST_SESSION_IFACE,
            'RecordVirtual',
            new GLib.Variant('(a{sv})', [{}])
        )).deepUnpack();

        let nodeId = null;
        const subId = Gio.DBus.session.signal_subscribe(
            SCREENCAST_BUS,
            SCREENCAST_STREAM_IFACE,
            'PipeWireStreamAdded',
            streamPath,
            null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sig, params) => {
                [nodeId] = params.deepUnpack();
            }
        );

        let sink = null;
        try {
            await dbusCall(SCREENCAST_BUS, sessionPath, SCREENCAST_SESSION_IFACE, 'Start');
            await t.until(() => nodeId !== null, 'PipeWireStreamAdded', 5000);
            Gio.DBus.session.signal_unsubscribe(subId);

            sink = Gio.Subprocess.new(
                ['gjs', '-m', sinkScript, String(nodeId), String(width), String(height)],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            await t.until(
                () => Main.layoutManager.monitors.length === beforeCount + 1,
                'virtual monitor hot-plug',
                6000
            );
        } catch (error) {
            Gio.DBus.session.signal_unsubscribe(subId);
            sink?.force_exit();
            try {
                await dbusCall(SCREENCAST_BUS, sessionPath, SCREENCAST_SESSION_IFACE, 'Stop');
            } catch {}
            throw error;
        }

        const after = await getState();
        const added = after.monitors.find(m => !before.has(m.connector));
        t.check(!!added, 'could not identify connector of hot-plugged virtual monitor');

        const handle = {
            connector: added.connector,
            sessionPath,
            sink,
            removed: false,
            remove: () => removeVirtual(handle),
        };
        virtuals.add(handle);
        return handle;
    }

    async function removeVirtual(handle) {
        if (!handle || handle.removed)
            return;
        handle.removed = true;
        virtuals.delete(handle);
        const beforeCount = Main.layoutManager.monitors.length;
        handle.sink?.force_exit();
        try {
            await dbusCall(SCREENCAST_BUS, handle.sessionPath, SCREENCAST_SESSION_IFACE, 'Stop');
        } catch {}
        await t.until(
            () => Main.layoutManager.monitors.length < beforeCount &&
                indexForConnector(handle.connector) === -1,
            `virtual monitor ${handle.connector} removal`,
            6000
        );
    }

    async function destroy() {
        for (const handle of [...virtuals]) {
            try {
                // eslint-disable-next-line no-await-in-loop -- sequential teardown
                await removeVirtual(handle);
            } catch {}
        }
        wireplumber?.force_exit();
        pipewire?.force_exit();
        wireplumber = null;
        pipewire = null;
    }

    return {
        getState,
        indexForConnector,
        connectorsByIndex,
        setPrimary,
        setEnabled: applyLayout,
        addVirtual,
        removeVirtual,
        destroy,
    };
}
