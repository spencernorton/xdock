// LauncherEntryRemoteModel: releasing a secondary well-known bus name must
// not drop an app's counters, progress or quicklist, and com.canonical.Unity
// must be unowned when lost and re-acquired on the next enable.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {QUICKLIST_PATH, exportQuicklist, openBusClient} from '../checks@xdock.test/launcher-client.js';

const XDOCK = 'xdock@spencercnorton.github.io';
const APP_ID = 'xdock-popup-test-00.desktop';
const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';

function callDbus(conn, method, variant, replyType) {
    return conn.call_sync(DBUS_NAME, DBUS_PATH, DBUS_NAME, method,
        variant, new GLib.VariantType(replyType), Gio.DBusCallFlags.NONE, -1, null).deep_unpack();
}

function nameHasOwner(name) {
    return callDbus(Gio.DBus.session, 'NameHasOwner', new GLib.Variant('(s)', [name]), '(b)')[0];
}

function getNameOwner(name) {
    return callDbus(Gio.DBus.session, 'GetNameOwner', new GLib.Variant('(s)', [name]), '(s)')[0];
}

export async function run(t) {
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    const prevBanners = notifications.get_boolean('show-banners');
    let publisher = null;
    let competitor = null;
    try {
        notifications.set_boolean('show-banners', true);
        t.settings.set_boolean('show-icons-emblems', true);
        await t.until(() => t.manager.remoteModel, 'remoteModel to exist');

        // 1. Secondary bus name ownership and release must not clear launcher entries.
        publisher = openBusClient();
        const extraName = 'org.example.XDockTempClient';
        callDbus(publisher, 'RequestName', new GLib.Variant('(su)', [extraName, 0]), '(u)');

        exportQuicklist(publisher);

        publisher.emit_signal(null, '/com/canonical/unity/launcherentry/test',
            'com.canonical.Unity.LauncherEntry', 'Update',
            new GLib.Variant('(sa{sv})', [`application://${APP_ID}`, {
                count: new GLib.Variant('x', 7),
                'count-visible': new GLib.Variant('b', true),
                progress: new GLib.Variant('d', 0.6),
                'progress-visible': new GLib.Variant('b', true),
                quicklist: new GLib.Variant('s', QUICKLIST_PATH),
            }]));
        publisher.flush_sync(null);

        const entry = t.manager.remoteModel.lookupById(APP_ID);
        await t.until(() => entry.count === 7 && entry.progress_visible && entry.quicklist,
            'remote entry to receive count, progress and quicklist');

        callDbus(publisher, 'ReleaseName', new GLib.Variant('(s)', [extraName]), '(u)');
        publisher.flush_sync(null);
        await t.wait(250);

        t.equal(entry.count, 7, 'count must survive releasing a second bus name');
        t.equal(entry.count_visible, true, 'count-visible must survive releasing a second bus name');
        t.equal(entry.progress_visible, true, 'progress-visible must survive releasing a second bus name');
        t.check(Math.abs(entry.progress - 0.6) < 0.01,
            'progress value must survive releasing a second bus name');
        t.check(Boolean(entry.quicklist), 'quicklist must survive releasing a second bus name');

        // Closing the publisher removes its unique name (:1.x), which must clear the entry.
        publisher.close_sync(null);
        publisher = null;
        await t.until(() => entry.count === 0 && !entry.count_visible &&
            !entry.progress_visible && !entry.quicklist,
        'entry to clear when the unique bus name vanishes');

        // 2. Losing com.canonical.Unity must unown it; disabling must not reclaim it,
        //    and re-enabling must take it again.
        const shellUnique = Gio.DBus.session.get_unique_name();
        await t.until(() => nameHasOwner('com.canonical.Unity') &&
            getNameOwner('com.canonical.Unity') === shellUnique,
        'XDock to own com.canonical.Unity initially');

        competitor = openBusClient();
        // ALLOW_REPLACEMENT (1) | REPLACE_EXISTING (2)
        callDbus(competitor, 'RequestName', new GLib.Variant('(su)', ['com.canonical.Unity', 3]), '(u)');
        await t.until(() => getNameOwner('com.canonical.Unity') === competitor.get_unique_name(),
            'competitor to take com.canonical.Unity');

        // Give the Shell's name_lost_handler a turn to run.
        await t.wait(150);

        await Main.extensionManager.disableExtension(XDOCK);
        competitor.close_sync(null);
        competitor = null;
        await t.wait(250);

        t.equal(nameHasOwner('com.canonical.Unity'), false,
            'com.canonical.Unity must stay unowned after loss and disable');

        await Main.extensionManager.enableExtension(XDOCK);
        await t.until(() => t.dock?.dash.getAppIcons().length, 'dock to re-enable');
        await t.until(() => nameHasOwner('com.canonical.Unity') &&
            getNameOwner('com.canonical.Unity') === shellUnique,
        'XDock to own com.canonical.Unity again on next enable');
    } finally {
        if (publisher && !publisher.is_closed())
            publisher.close_sync(null);
        if (competitor && !competitor.is_closed())
            competitor.close_sync(null);
        if (Main.extensionManager.lookup(XDOCK)?.state !== 1)
            await Main.extensionManager.enableExtension(XDOCK);
        notifications.set_boolean('show-banners', prevBanners);
    }
}
