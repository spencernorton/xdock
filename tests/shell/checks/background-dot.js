import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {A, B, Manager, service, scope, stopItem} from '../checks@xdock.test/background.js';

async function picture(name, height) {
    const file = Gio.File.new_for_path(`${GLib.getenv('XDOCK_CHECK_OUT')}/background-${name}.png`);
    const stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    try {
        await new Shell.Screenshot().screenshot_area(320, 800 - height, 640, height, stream);
    } finally {
        stream.close(null);
    }
}

export async function run(t) {
    const {unitAppId} = await t.load('backgroundApps.js');
    for (const [unit, app] of [
        ['app-gnome-brave\\x2dbrowser-12345.scope', 'brave-browser'],
        ['app-com.google.Chrome-9.scope', 'com.google.Chrome'],
        ['app-org.x\x40autostart.service', 'org.x'],
        ['app-my\\x2dlauncher-org.x\x4042.service', 'org.x'],
        ['app-gnome-org.x.service', 'org.x'],
        ['app-org.x.service', 'org.x'],
        ['app-org.x.scope', null], ['app-gnome-org.x.slice', null],
        ['app-a-b-c-42.scope', null], ['org.x.service', null],
    ])
        t.equal(unitAppId(unit), app, unit);

    const third = 'xdock-popup-test-02.desktop';
    global.settings.set_strv('favorite-apps', [`${A}.desktop`, `${B}.desktop`, third]);
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_enum('dock-position', St.Side.BOTTOM);
    t.settings.set_boolean('magnify-icons', false);
    t.settings.set_int('dash-max-icon-size', 64);
    t.settings.set_string('running-indicator-style', 'DOT');
    await t.move(10, 50);
    await t.until(() => t.icon(third)?.mapped && t.dock.getDockState() === 2, 'three pinned icons');
    const client = await t.window(A);
    client.window.minimize();
    const manager = new Manager(scope, service, service.replace('01@', '03@'));
    try {
        const a = t.icon(`${A}.desktop`);
        const b = t.icon(`${B}.desktop`);
        const indicator = icon => icon._indicator._indicators.find(i => i._area);
        await t.until(() => b.backgroundRunning, 'snapshot to find the service');
        t.check(!t.icon('xdock-popup-test-03.desktop'), 'no new icon for a background process');
        t.check(a.running && !a.backgroundRunning, 'minimized window is running normally');
        t.check(!b.running && b.accessibleName.includes('running in the background'), 'accessible state');
        await t.wait(300);
        t.equal(b.icon.iconSize, 64, 'icon size');
        const area = icon => indicator(icon)._area;
        t.check(indicator(b)._area.mapped && !indicator(t.icon(third))._area.visible, 'only live marks');
        const place = icon => [area(icon).y, area(icon).width, area(icon).height];
        t.equal(place(b), place(a), 'same dot position');
        t.check(area(b)._quiet && !area(a)._quiet &&
            area(b)._style.u_fill[3] === area(a)._style.u_fill[3] * 0.45, 'smaller and quieter');
        await picture('dock', 155);
        b.popupMenu();
        await t.wait(400);
        const item = stopItem(b);
        t.check(item?.can_focus && !b._menu._quitMenuItem.visible, 'focusable Stop replaces Quit');
        await picture('menu', 500);
        await t.click(...t.middle(item));
        await t.until(() => manager.stops.length, 'one click stops the service');
        t.equal(manager.stops, [[service, 'replace']], 'only the exact unit');
        manager.change(service, false);
        await t.until(() => !indicator(b)._area.visible, 'dot fades out');
        t.check(!b.accessibleName.includes('background'), 'name restored');
        manager.load(service);
        await t.wait(1300);
        t.check(!b.backgroundRunning, 'a service that is only loaded does not run');
        manager.change(service, true);
        await t.until(() => indicator(b)._area.visible, 'restarted service');
        manager.state(service, 'inactive');
        await t.until(() => !indicator(b)._area.visible, 'inactive service still loaded');
        manager.state(service, 'active');
        await t.until(() => indicator(b)._area.visible, 'same unit active again');
        t.equal(manager.lists, 1, 'only one snapshot');
        manager.reload();
        await t.wait(1500);
        t.check(b.backgroundRunning && indicator(b)._area.visible, 'dot survives a reload of systemd');
    } finally {
        manager.close();
        await client.close();
    }
}
