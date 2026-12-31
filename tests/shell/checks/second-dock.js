// monitors: 1
// timeout: 60
// Checks whether XDock keeps its size and place when a second dock-like
// extension (manipulating Main.overview.dash and layoutManager.addChrome) is
// enabled after XDock and before XDock, and whether that one keeps its own.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {getDockActors, verifyDocks} from '../checks@xdock.test/monitors.js';

const PEER_UUID = 'second-dock@xdock.test';

function readDockGeometry(t) {
    const actors = getDockActors();
    t.equal(actors.length, 1, 'exactly one xdockContainer');
    const [actor] = actors;
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    const dash = t.dock?.dash;
    const dashHeight = dash ? dash.get_transformed_size()[1] : 0;
    return {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
        visible: actor.visible,
        dashVisible: Boolean(dash?.visible),
        dashHeight: Math.round(dashHeight),
    };
}

function collectDrift(actual, baseline, label) {
    const eps = 2;
    const issues = [];
    if (!actual.visible)
        issues.push(`${label}: dock container hidden`);
    if (!actual.dashVisible)
        issues.push(`${label}: dock dash hidden`);
    if (actual.dashHeight <= 10)
        issues.push(`${label}: dock dash height collapsed to ${actual.dashHeight}`);
    if (Math.abs(actual.x - baseline.x) > eps || Math.abs(actual.y - baseline.y) > eps) {
        issues.push(`${label}: dock position changed from ` +
            `(${baseline.x},${baseline.y}) to (${actual.x},${actual.y})`);
    }
    if (Math.abs(actual.width - baseline.width) > eps ||
        Math.abs(actual.height - baseline.height) > eps) {
        issues.push(`${label}: dock size changed from ${baseline.width}x${baseline.height} ` +
            `to ${actual.width}x${actual.height}`);
    }
    return issues;
}

// The other dock is a Dash.Dash as well, but not the Shell's.
function peerDamage(label) {
    const container = Main.uiGroup.get_children().find(actor => actor.name === 'secondDockContainer');
    const dash = container?.child;
    const height = Math.round(dash?.height ?? 0);
    return dash?.visible && container.visible && height > 10
        ? [] : [`${label}: the second dock is hidden or ${height} px high`];
}

export async function run(t) {
    const peer = Main.extensionManager.lookup(PEER_UUID);
    t.check(!!peer, `fixture extension ${PEER_UUID} must be installed`);

    await verifyDocks(t, [0], 'baseline XDock alone');
    const baseline = readDockGeometry(t);
    t.check(baseline.width > 0 && baseline.height > 10 && baseline.dashVisible,
        `valid baseline geometry: ${JSON.stringify(baseline)}`);

    // The app grid drags its icons in the size it finds here.
    t.equal(Main.overview.dash.iconSize, t.dock.dash.iconSize, 'the size of a dragged icon');

    const failures = [];
    try {
        // Case 1: Second dock enabled AFTER XDock.
        Main.extensionManager.enableExtension(PEER_UUID);
        await t.until(() => peer.state === 1, 'second dock to enable after XDock');
        await t.wait(300);
        failures.push(...collectDrift(readDockGeometry(t), baseline, 'second dock enabled after XDock'));
        failures.push(...peerDamage('second dock enabled after XDock'));

        // Clean up peer before Case 2.
        Main.extensionManager.disableExtension(PEER_UUID);
        await t.until(() => peer.state === 2, 'second dock to disable');
        await t.wait(200);

        // Case 2: Second dock enabled BEFORE XDock.
        Main.extensionManager.disableExtension(t.extension.uuid);
        await t.until(() => t.extension.state === 2 && getDockActors().length === 0,
            'XDock to disable before order-2 test');
        Main.extensionManager.enableExtension(PEER_UUID);
        await t.until(() => peer.state === 1, 'second dock to enable before XDock');
        await t.wait(200);

        Main.extensionManager.enableExtension(t.extension.uuid);
        await t.until(() => t.extension.state === 1, 'XDock to enable after second dock');
        await t.wait(300);
        failures.push(...collectDrift(readDockGeometry(t), baseline, 'second dock enabled before XDock'));
        failures.push(...peerDamage('second dock enabled before XDock'));

        // Without XDock the second dock is as it was.
        Main.extensionManager.disableExtension(t.extension.uuid);
        await t.until(() => t.extension.state === 2 && getDockActors().length === 0,
            'XDock to disable beside the second dock');
        await t.wait(200);
        failures.push(...peerDamage('XDock disabled again'));
    } finally {
        if (peer.state === 1)
            Main.extensionManager.disableExtension(PEER_UUID);
        if (t.extension.state !== 1)
            Main.extensionManager.enableExtension(t.extension.uuid);
    }

    t.check(failures.length === 0, failures.join('; '));
}
