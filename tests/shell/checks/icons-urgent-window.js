// timeout: 45
// A window that asks for attention brings the dock in and is announced, but not
// under Do Not Disturb. It gets its turn when that ends.
import Gio from 'gi://Gio';

const APP = 'xdock-popup-test-00';
const [HIDDEN, SHOWN] = [0, 2];

export async function run(t) {
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    const doNotDisturb = async on => {
        notifications.set_boolean('show-banners', !on);
        await t.until(() => t.manager.notificationsMonitor.dndMode === on, `Do Not Disturb ${on}`);
    };
    const hidden = message => t.until(() => t.dock.getDockState() === HIDDEN, message, 8000);

    t.settings.set_boolean('intellihide', false);
    await t.move(640, 300);
    await doNotDisturb(true);
    const {window, close} = await t.window(APP, 'A window');
    const other = await t.window('xdock-popup-test-01', 'Another window');
    window.minimize();
    await t.until(() => window.minimized, 'the minimized window');
    await hidden('the dock to hide');

    const icon = t.icon(`${APP}.desktop`);
    const announced = [];
    const accessible = icon.get_accessible();
    const id = accessible.connect('notification', (_accessible, text) => announced.push(text));
    let reveals = 0;
    const showing = t.dock.dash.connect('notify::requires-visibility', dash => {
        reveals += dash.requiresVisibility ? 1 : 0;
    });
    try {
        window.set_demands_attention();
        await t.until(() => window.demandsAttention, 'the window to demand attention');
        await t.wait(500);
        t.equal([icon.urgent, announced, reveals], [false, [], 0],
            'urgent, announced, revealed under Do Not Disturb');
        t.equal(t.dock.getDockState(), HIDDEN, 'the dock stays hidden');
        t.check(!icon.accessible_name.includes('needs attention'), `name: ${icon.accessible_name}`);

        // More windows of the app do not change that.
        const second = await t.window(APP, 'A second window');
        await t.until(() => icon.windowsCount === 2, 'the second window');
        t.equal([icon.urgent, announced, reveals], [false, [], 0], 'after another window came');
        await second.close();

        await doNotDisturb(false);
        await t.until(() => icon.urgent && t.dock.getDockState() === SHOWN,
            'the dock to show the request after Do Not Disturb');
        t.equal(announced.length, 1, 'announced once');
        t.check(announced[0].includes('needs attention'), `announced: ${announced}`);

        await doNotDisturb(true);
        await t.until(() => !icon.urgent, 'Do Not Disturb to silence it again');
        t.check(!icon.accessible_name.includes('needs attention'), `name: ${icon.accessible_name}`);
        await hidden('the dock to hide again');

        // Dealt with meanwhile.
        window.activate(global.get_current_time());
        await t.until(() => !window.demandsAttention, 'the window to be content');
        await doNotDisturb(false);
        await t.wait(300);
        t.equal([icon.urgent, announced.length], [false, 1], 'nothing is left to announce');
    } finally {
        accessible.disconnect(id);
        t.dock.dash.disconnect(showing);
        notifications.set_boolean('show-banners', false);
    }
    await other.close();
    await close();
}
