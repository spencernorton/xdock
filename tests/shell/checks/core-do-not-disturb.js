// timeout: 45
// Do Not Disturb hides counters. Progress and quick lists come through the
// same model and stay.
import Gio from 'gi://Gio';

export async function run(t) {
    // The Shell logs errors of its own when it ends right after it started.
    await t.wait(1500);
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    const {manager} = t;
    notifications.set_boolean('show-banners', true);
    await t.until(() => !manager.notificationsMonitor.dndMode, 'ordinary notifications');
    const model = manager.remoteModel;
    t.check(model, 'a model');

    notifications.set_boolean('show-banners', false);
    await t.until(() => manager.notificationsMonitor.dndMode, 'Do Not Disturb');
    t.check(manager.remoteModel === model, 'the model stays under Do Not Disturb');

    t.settings.set_boolean('show-icons-emblems', false);
    await t.until(() => manager.remoteModel !== model, 'the model to go with the badges');
    t.equal(manager.remoteModel, null, 'no model without badges');
    t.settings.set_boolean('show-icons-emblems', true);
    await t.until(() => manager.remoteModel, 'the model to come back');
}
