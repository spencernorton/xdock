// An app that sends one update and leaves the bus at once takes its badge along.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {openBusClient} from '../checks@xdock.test/launcher-client.js';

const APP_ID = 'xdock-popup-test-00.desktop';

function publish(count, stay = false) {
    const publisher = openBusClient();
    publisher.emit_signal(null, '/com/canonical/unity/launcherentry/test',
        'com.canonical.Unity.LauncherEntry', 'Update',
        new GLib.Variant('(sa{sv})', [`application://${APP_ID}`, {
            count: new GLib.Variant('x', count),
            'count-visible': new GLib.Variant('b', true),
        }]));
    publisher.flush_sync(null);
    if (!stay)
        publisher.close_sync(null);
    return publisher;
}

export async function run(t) {
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    let resident = null;
    notifications.set_boolean('show-banners', true);
    try {
        await t.until(() => t.manager.remoteModel, 'the model');
        const entry = t.manager.remoteModel.lookupById(APP_ID);
        const counts = [];
        entry.connect('count-changed', ({count}) => counts.push(count));
        const icon = t.icon(APP_ID);

        for (const count of [92, 93]) {
            publish(count);
            /* eslint-disable no-await-in-loop -- one after the other */
            await t.until(() => counts.includes(count), `the update ${count}`);
            await t.until(() => entry.count === 0 && !entry.count_visible, `the count ${count} to go`);
            await t.until(() => !icon._notificationBadge?._count, `the badge ${count} to go`);
            /* eslint-enable no-await-in-loop */
        }

        // One that stays keeps its count, also when another comes and goes.
        resident = publish(5, true);
        await t.until(() => entry.count === 5, 'the count of an app that stays');
        publish(94);
        await t.until(() => counts.includes(94) && entry.count === 5, 'its count to come back');
        await t.wait(300);
        t.equal([entry.count, entry.count_visible], [5, true], 'the count of an app that stays');
    } finally {
        resident?.close_sync(null);
        notifications.set_boolean('show-banners', false);
    }
}
