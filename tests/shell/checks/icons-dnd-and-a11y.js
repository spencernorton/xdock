// Do Not Disturb hides counters and urgency while keeping progress bars and
// quicklists without rebuilding the dock, and accessible names compose app
// name, unread count, progress, urgency and hot-key overlay number.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {QUICKLIST_PATH, exportQuicklist, openBusClient} from '../checks@xdock.test/launcher-client.js';

const APP_ID = 'xdock-popup-test-00.desktop';
const FRESH_APP_ID = 'xdock-popup-test-02.desktop';

function sendUpdate(client, props, appId = APP_ID) {
    client.emit_signal(null, '/com/canonical/unity/launcherentry/test',
        'com.canonical.Unity.LauncherEntry', 'Update',
        new GLib.Variant('(sa{sv})', [`application://${appId}`, props]));
    client.flush_sync(null);
}

export async function run(t) {
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    const prevBanners = notifications.get_boolean('show-banners');
    const prevFavorites = global.settings.get_strv('favorite-apps');
    const publisher = openBusClient();
    exportQuicklist(publisher);
    let announceSignalId = 0;
    let iconRef = null;
    try {
        notifications.set_boolean('show-banners', true);
        t.settings.set_boolean('show-icons-emblems', true);
        t.settings.set_boolean('show-icons-notifications-counter', true);
        t.settings.set_boolean('dock-fixed', true);
        await t.wait(250);

        const dockBefore = t.dock;
        const icon = await t.until(() => t.icon(APP_ID), 'pinned app icon');
        iconRef = icon;
        const baseName = icon.app.get_name();

        const announcements = [];
        const accessible = icon.get_accessible();
        announceSignalId = accessible.connect('notification', (_acc, text) => {
            announcements.push(text);
        });

        // Verify base accessible name.
        t.equal(icon.accessible_name, baseName, 'initial accessible name is the app name');

        // Send count, progress, urgency and quicklist while DND is off.
        sendUpdate(publisher, {
            count: new GLib.Variant('x', 3),
            'count-visible': new GLib.Variant('b', true),
            progress: new GLib.Variant('d', 0.42),
            'progress-visible': new GLib.Variant('b', true),
            urgent: new GLib.Variant('b', true),
            quicklist: new GLib.Variant('s', QUICKLIST_PATH),
        });

        const getUnityIndicator = () => icon._indicator?._indicators?.find(
            i => '_progressOverlayArea' in i) ?? null;

        await t.until(() => icon._notificationBadge?._count === 3 &&
            getUnityIndicator()?._progressOverlayArea && icon.urgent,
        'badge, progress bar and urgency to appear');

        // Item 8: composed accessible name includes name, urgency, count, progress.
        t.check(icon.accessible_name.includes(baseName),
            `accessible name should include app name: ${icon.accessible_name}`);
        t.check(icon.accessible_name.includes('3 unread notifications'),
            `accessible name should include unread count: ${icon.accessible_name}`);
        t.check(icon.accessible_name.includes('42% complete'),
            `accessible name should include progress: ${icon.accessible_name}`);
        t.check(icon.accessible_name.includes('needs attention'),
            `accessible name should include urgency: ${icon.accessible_name}`);
        t.check(announcements.some(text => text.includes(baseName) && text.includes('needs attention')),
            `urgent icon should emit assertive announcement: ${JSON.stringify(announcements)}`);

        // Hot-key overlay number appears only while overlay is shown.
        icon.setNumberOverlay(1);
        t.check(!icon.accessible_name.startsWith('1: '),
            `hidden number overlay must not prefix name: ${icon.accessible_name}`);
        icon.toggleNumberOverlay(true);
        t.check(icon.accessible_name.startsWith('1: '),
            `visible number overlay must prefix name: ${icon.accessible_name}`);
        icon.toggleNumberOverlay(false);
        t.check(!icon.accessible_name.startsWith('1: '),
            `hiding number overlay must remove prefix: ${icon.accessible_name}`);

        // Item 3: toggle Do Not Disturb ON without rebuilding the dock.
        notifications.set_boolean('show-banners', false);
        await t.until(() => !icon._notificationBadge && !icon.urgent,
            'Do Not Disturb to hide counter badge and urgency');

        t.check(t.dock === dockBefore, 'toggling DND must not rebuild the dock');
        t.check(t.icon(APP_ID) === icon, 'toggling DND must update existing icon in place');
        t.check(Boolean(getUnityIndicator()?._progressOverlayArea),
            'Do Not Disturb must keep the progress bar visible');

        // Progress updates must keep working while DND is active.
        sendUpdate(publisher, {
            progress: new GLib.Variant('d', 0.75),
            'progress-visible': new GLib.Variant('b', true),
        });
        await t.until(() => Math.abs((getUnityIndicator()?._progressOverlayArea?._progress ?? 0) - 0.75) < 0.01,
            'progress bar to update during Do Not Disturb');
        t.check(icon.accessible_name.includes('75% complete') &&
            !icon.accessible_name.includes('unread') &&
            !icon.accessible_name.includes('needs attention'),
        `DND accessible name should keep progress without count/urgency: ${icon.accessible_name}`);

        // Icons made under Do Not Disturb show progress and the quicklist too,
        // but no counter and no urgency.
        await t.until(() => t.manager.remoteModel.lookupById(APP_ID).quicklist,
            'the quicklist under Do Not Disturb');

        global.settings.set_strv('favorite-apps', [...prevFavorites, FRESH_APP_ID]);
        const freshIcon = await t.until(() => t.icon(FRESH_APP_ID), 'fresh icon under DND');
        sendUpdate(publisher, {
            count: new GLib.Variant('x', 4),
            'count-visible': new GLib.Variant('b', true),
            progress: new GLib.Variant('d', 0.5),
            'progress-visible': new GLib.Variant('b', true),
            urgent: new GLib.Variant('b', true),
            quicklist: new GLib.Variant('s', QUICKLIST_PATH),
        }, FRESH_APP_ID);
        const freshUnity = () => freshIcon._indicator?._indicators?.find(
            i => '_progressOverlayArea' in i) ?? null;
        await t.until(() => freshUnity()?._progressOverlayArea &&
            Math.abs(freshUnity()._progressOverlayArea._progress - 0.5) < 0.01,
        'fresh icon under DND to show progress bar');
        t.check(!freshIcon._notificationBadge, 'fresh icon under DND must hide counter badge');
        t.check(!freshIcon.urgent, 'fresh icon under DND must suppress urgency');
        await t.until(() => t.manager.remoteModel.lookupById(FRESH_APP_ID).quicklist,
            'the quicklist of the fresh icon');
        global.settings.set_strv('favorite-apps', prevFavorites);
        await t.until(() => !t.icon(FRESH_APP_ID), 'fresh icon removed');

        // Toggle Do Not Disturb OFF: counter and urgency return on the same icon.
        notifications.set_boolean('show-banners', true);
        await t.until(() => icon._notificationBadge?._count === 3 && icon.urgent,
            'ending Do Not Disturb to restore counter badge and urgency');
        t.check(t.dock === dockBefore && t.icon(APP_ID) === icon,
            'ending DND must not rebuild the dock');
        t.check(Boolean(getUnityIndicator()?._progressOverlayArea),
            'progress bar must remain after ending DND');

        // Clear all indicators and verify accessible name returns cleanly to base name.
        sendUpdate(publisher, {
            count: new GLib.Variant('x', 0),
            'count-visible': new GLib.Variant('b', false),
            progress: new GLib.Variant('d', 0),
            'progress-visible': new GLib.Variant('b', false),
            urgent: new GLib.Variant('b', false),
        });
        await t.until(() => !icon.urgent && !getUnityIndicator()?._progressOverlayArea &&
            icon.accessible_name === baseName,
        `accessible name to return to base name, got: ${icon.accessible_name}`);
    } finally {
        if (announceSignalId && iconRef)
            iconRef.get_accessible().disconnect(announceSignalId);
        if (!publisher.is_closed())
            publisher.close_sync(null);
        global.settings.set_strv('favorite-apps', prevFavorites);
        notifications.set_boolean('show-banners', prevBanners);
    }
}
