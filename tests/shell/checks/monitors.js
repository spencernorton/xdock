// monitors: 1
// timeout: 90
// Multi-monitor, hot-plug, renamed connector, primary change, and preferred-monitor checks.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createMonitorController, verifyDocks} from '../checks@xdock.test/monitors.js';

export async function run(t) {
    const monitors = createMonitorController(t);
    try {
        const initial = await monitors.connectorsByIndex();
        t.equal(initial.length, 1, 'starts with one monitor');
        const baseConn = initial[0];

        // 1 monitor: dock on primary.
        await verifyDocks(t, [Main.layoutManager.primaryIndex], '1 monitor primary');

        // 2 monitors: hot-plug second monitor, dock stays on primary.
        const second = await monitors.addVirtual();
        t.equal(Main.layoutManager.monitors.length, 2, '2 monitors after hot-plug');
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], '2 monitors primary base');

        // Primary changes with 2 monitors.
        await monitors.setPrimary(second.connector);
        await verifyDocks(t, [monitors.indexForConnector(second.connector)], '2 monitors primary moved to second');
        await monitors.setPrimary(baseConn);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], '2 monitors primary restored to base');

        // 3 monitors: hot-plug third monitor and cycle primary across all three.
        const third = await monitors.addVirtual();
        t.equal(Main.layoutManager.monitors.length, 3, '3 monitors after hot-plug');
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], '3 monitors primary base');
        await monitors.setPrimary(third.connector);
        await verifyDocks(t, [monitors.indexForConnector(third.connector)], '3 monitors primary third');
        await monitors.setPrimary(second.connector);
        await verifyDocks(t, [monitors.indexForConnector(second.connector)], '3 monitors primary second');
        await monitors.setPrimary(baseConn);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], '3 monitors primary base again');

        // preferred-monitor=0 tracks primary display.
        t.settings.set_boolean('multi-monitor', false);
        t.settings.set_int('preferred-monitor', 0);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], 'preferred-monitor=0 on base');
        await monitors.setPrimary(second.connector);
        await verifyDocks(t, [monitors.indexForConnector(second.connector)], 'preferred-monitor=0 follows primary');
        await monitors.setPrimary(baseConn);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], 'preferred-monitor=0 back to base');

        // preferred-monitor=-2 with a present connector pins dock to that connector.
        const targetConnector = third.connector;
        t.settings.set_int('preferred-monitor', -2);
        t.settings.set_string('preferred-monitor-by-connector', targetConnector);
        await verifyDocks(t, [monitors.indexForConnector(targetConnector)],
            `preferred-monitor=-2 on present ${targetConnector}`);

        // Dock's monitor goes away -> falls back to primary.
        await third.remove();
        t.equal(Main.layoutManager.monitors.length, 2, '2 monitors after removing dock monitor');
        await verifyDocks(t, [monitors.indexForConnector(baseConn)],
            'dock monitor removed falls back to primary');

        // Dock's monitor comes back under the same connector name -> dock returns to it.
        const thirdBack = await monitors.addVirtual();
        t.equal(thirdBack.connector, targetConnector, 're-plugged monitor reused connector name');
        await verifyDocks(t, [monitors.indexForConnector(targetConnector)],
            'dock monitor re-plugged restores dock to connector');

        // Dock's monitor goes away and a replacement comes back under ANOTHER connector name:
        // remove both virtual monitors, then plug one back (takes Meta-1 instead of Meta-2).
        await thirdBack.remove();
        await second.remove();
        t.equal(Main.layoutManager.monitors.length, 1, '1 monitor after removing both virtuals');
        await verifyDocks(t, [monitors.indexForConnector(baseConn)], 'single monitor fallback');

        const renamed = await monitors.addVirtual();
        t.check(renamed.connector !== targetConnector,
            `expected renamed connector different from ${targetConnector}, got ${renamed.connector}`);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)],
            `renamed connector ${renamed.connector} does not match ${targetConnector}, stays on primary`);
        await monitors.setPrimary(renamed.connector);
        await verifyDocks(t, [monitors.indexForConnector(renamed.connector)],
            'missing connector follows primary onto renamed monitor');
        await monitors.setPrimary(baseConn);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)],
            'missing connector follows primary back to base');

        // preferred-monitor=-2 with an explicitly missing connector name.
        t.settings.set_string('preferred-monitor-by-connector', 'Disconnected-99');
        await verifyDocks(t, [monitors.indexForConnector(baseConn)],
            'preferred-monitor=-2 missing connector on primary');
        await monitors.setPrimary(renamed.connector);
        await verifyDocks(t, [monitors.indexForConnector(renamed.connector)],
            'preferred-monitor=-2 missing connector follows primary');
        await monitors.setPrimary(baseConn);
        await verifyDocks(t, [monitors.indexForConnector(baseConn)],
            'preferred-monitor=-2 missing connector returns to base');

        // multi-monitor=true across 2, 3, and hot-unplug back to 1.
        t.settings.set_boolean('multi-monitor', true);
        await verifyDocks(t, [0, 1], 'multi-monitor 2 displays');

        const extra = await monitors.addVirtual();
        await verifyDocks(t, [0, 1, 2], 'multi-monitor 3 displays');

        await monitors.setPrimary(extra.connector);
        await verifyDocks(t, [0, 1, 2], 'multi-monitor 3 displays after primary change');

        await extra.remove();
        await verifyDocks(t, [0, 1], 'multi-monitor after removing primary virtual monitor');

        await renamed.remove();
        await verifyDocks(t, [0], 'multi-monitor back to 1 display');
    } finally {
        await monitors.destroy();
    }
}
