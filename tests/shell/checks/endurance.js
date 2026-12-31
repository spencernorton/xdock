// monitors: 1
// timeout: 240
// only: named
// 50 rounds of monitor hot-unplug plus lock/unlock after a 10-round warm-up,
// measured against a control run without XDock enabled.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createMonitorController, getDockActors, verifyDocks} from '../checks@xdock.test/monitors.js';

const WARMUP_ROUNDS = 10;
const MEASURE_ROUNDS = 50;

function reportNumber(name, value) {
    console.log(`XDOCK-CHECK number: ${name} ${value}`);
}

function countStageActors(root) {
    let count = 1;
    for (const child of root.get_children())
        count += countStageActors(child);
    return count;
}

function readPssKb() {
    const [ok, bytes] = GLib.file_get_contents('/proc/self/smaps_rollup');
    if (!ok)
        return -1;
    const text = new TextDecoder().decode(bytes);
    const match = text.match(/^Pss:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) : -1;
}

function readHeapBytes() {
    const path = `${GLib.getenv('XDG_RUNTIME_DIR')}/gc-mem-${GLib.get_monotonic_time()}.json`;
    System.dumpMemoryInfo(path);
    const [ok, bytes] = GLib.file_get_contents(path);
    GLib.unlink(path);
    if (!ok)
        return {gcBytes: -1, mallocBytes: -1};
    const text = new TextDecoder().decode(bytes);
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
    return {
        gcBytes: parsed.gcBytes ?? -1,
        mallocBytes: parsed.mallocBytes ?? -1,
    };
}

async function sample(t) {
    System.gc();
    await t.wait(40);
    System.gc();
    await t.wait(40);
    const {gcBytes, mallocBytes} = readHeapBytes();
    return {
        pssKb: readPssKb(),
        gcBytes,
        mallocBytes,
        stageActors: countStageActors(global.stage),
    };
}

async function runRound(t, monitors, withXDock) {
    const virtual = await monitors.addVirtual();
    if (withXDock) {
        await t.until(() => getDockActors().length === 1 && getDockActors()[0].opacity === 255,
            'dock ready after hot-plug', 5000);
    }
    await virtual.remove();
    if (withXDock) {
        await t.until(() => getDockActors().length === 1 && getDockActors()[0].opacity === 255,
            'dock ready after hot-unplug', 5000);
    }

    Main.sessionMode.pushMode('unlock-dialog');
    await t.until(
        () => Main.sessionMode.currentMode === 'unlock-dialog' &&
            (!withXDock || (t.extension.state === 2 && getDockActors().length === 0)),
        'lock during endurance round',
        5000
    );
    Main.sessionMode.popMode('unlock-dialog');
    await t.until(
        () => Main.sessionMode.currentMode === 'user' &&
            (!withXDock || (t.extension.state === 1 &&
                getDockActors().length === 1 &&
                getDockActors()[0].opacity === 255)),
        'unlock during endurance round',
        5000
    );
}

async function runPhase(t, monitors, prefix, withXDock) {
    for (let i = 0; i < WARMUP_ROUNDS; i++) {
        // eslint-disable-next-line no-await-in-loop -- sequential rounds
        await runRound(t, monitors, withXDock);
    }
    const warmup = await sample(t);

    for (let i = 0; i < MEASURE_ROUNDS; i++) {
        // eslint-disable-next-line no-await-in-loop -- sequential rounds
        await runRound(t, monitors, withXDock);
    }
    const end = await sample(t);

    reportNumber(`${prefix}_warmup_pss_kb`, warmup.pssKb);
    reportNumber(`${prefix}_end_pss_kb`, end.pssKb);
    reportNumber(`${prefix}_delta_pss_kb`, end.pssKb - warmup.pssKb);
    reportNumber(`${prefix}_warmup_gc_bytes`, warmup.gcBytes);
    reportNumber(`${prefix}_end_gc_bytes`, end.gcBytes);
    reportNumber(`${prefix}_delta_gc_bytes`, end.gcBytes - warmup.gcBytes);
    reportNumber(`${prefix}_warmup_malloc_bytes`, warmup.mallocBytes);
    reportNumber(`${prefix}_end_malloc_bytes`, end.mallocBytes);
    reportNumber(`${prefix}_delta_malloc_bytes`, end.mallocBytes - warmup.mallocBytes);
    reportNumber(`${prefix}_warmup_stage_actors`, warmup.stageActors);
    reportNumber(`${prefix}_end_stage_actors`, end.stageActors);
    reportNumber(`${prefix}_delta_stage_actors`, end.stageActors - warmup.stageActors);

    return {warmup, end};
}

export async function run(t) {
    const started = GLib.get_monotonic_time();
    const monitors = createMonitorController(t);
    try {
        // The Shell fills its app grid 20 seconds after its start, which would
        // count as leftovers of whichever phase it falls into.
        const {appDisplay} = Main.overview._overview.controls;
        await t.until(() => appDisplay._orderedItems.length > 0, 'the app grid of the Shell', 40000);

        // Phase 1: Control run with XDock disabled.
        Main.extensionManager.disableExtension(t.extension.uuid);
        await t.until(() => t.extension.state === 2 && getDockActors().length === 0,
            'XDock to disable for control phase', 5000);
        const control = await runPhase(t, monitors, 'control', false);

        // Phase 2: XDock enabled.
        Main.extensionManager.enableExtension(t.extension.uuid);
        await t.until(() => t.extension.state === 1, 'XDock to enable for measured phase', 5000);
        await verifyDocks(t, [0], 'XDock ready before endurance phase');
        const xdock = await runPhase(t, monitors, 'xdock', true);

        const elapsed = ((GLib.get_monotonic_time() - started) / 1e6).toFixed(1);
        reportNumber('elapsed_seconds', elapsed);

        // Dock must still be present, properly placed, and working.
        await verifyDocks(t, [0], 'after 50 endurance rounds');
        t.settings.set_enum('show-apps-action', 1);
        await t.wait(150);
        const [bx, by] = t.middle(t.dock.dash.showAppsButton);
        await t.click(bx, by);
        await t.until(() => t.launcher?.isOpen, 'launcher to open after endurance');
        await t.type('test 02');
        t.equal(t.launcher._entry.get_text(), 'test 02', 'launcher input works after endurance');
        await t.key(Clutter.KEY_Escape);
        await t.until(() => !t.launcher?.isOpen, 'launcher to close after endurance');

        // Actor count stability check (fail only on missing dock or leftover actors).
        const controlActorDrift = Math.max(0, control.end.stageActors - control.warmup.stageActors);
        const xdockActorDrift = xdock.end.stageActors - xdock.warmup.stageActors;
        t.check(xdockActorDrift <= controlActorDrift + 5,
            `leftover stage actors after 50 rounds: xdock drift=${xdockActorDrift}, ` +
            `control drift=${controlActorDrift}`);
    } finally {
        if (Main.sessionMode.currentMode === 'unlock-dialog')
            Main.sessionMode.popMode('unlock-dialog');
        if (t.extension.state !== 1)
            Main.extensionManager.enableExtension(t.extension.uuid);
        await monitors.destroy();
    }
}
