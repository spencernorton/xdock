// monitors: 1
// timeout: 240
// only: named
// Captures deterministic PNG screenshots of the dock and launcher in fixed
// states under both default and custom user settings, written to XDOCK_CHECK_OUT.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {verifyDocks} from '../checks@xdock.test/monitors.js';

const PINNED_APPS = [
    'xdock-popup-test-00.desktop',
    'xdock-popup-test-01.desktop',
    'xdock-popup-test-02.desktop',
    'xdock-popup-test-03.desktop',
    'xdock-popup-test-04.desktop',
];

const DRAWER_ID = 'xdock-pictures-drawer';
const DRAWER_APPS = [
    'xdock-popup-test-05.desktop',
    'xdock-popup-test-06.desktop',
    'xdock-popup-test-07.desktop',
    'xdock-popup-test-08.desktop',
];

const WALLPAPER_COLOR = '#2b303b';

function nextFrame() {
    return new Promise(resolve => {
        const id = global.stage.connect('after-paint', () => {
            global.stage.disconnect(id);
            resolve();
        });
        global.stage.queue_redraw();
    });
}

async function settleFrames(t, frames = 3) {
    for (let i = 0; i < frames; i++) {
        // eslint-disable-next-line no-await-in-loop -- wait sequential paints
        await nextFrame();
    }
    await t.wait(60);
    await nextFrame();
}

function stripPngTextChunks(bytes) {
    // PNG format: 8-byte signature followed by [4B length][4B type][data][4B CRC] chunks.
    // Shell.Screenshot writes a tEXt "Creation Time" chunk with the wall-clock second.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = [bytes.slice(0, 8)];
    let offset = 8;
    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7]
        );
        const chunkEnd = offset + 12 + length;
        if (chunkEnd > bytes.length)
            break;
        if (type !== 'tEXt')
            out.push(bytes.slice(offset, chunkEnd));
        offset = chunkEnd;
    }
    const total = out.reduce((sum, part) => sum + part.length, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const part of out) {
        merged.set(part, pos);
        pos += part.length;
    }
    return merged;
}

async function captureArea(screenshot, outDir, filename, x, y, width, height) {
    const path = GLib.build_filenamev([outDir, filename]);
    const file = Gio.File.new_for_path(path);
    const stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    try {
        await screenshot.screenshot_area(x, y, width, height, stream);
    } finally {
        stream.close(null);
    }
    const [ok, bytes] = GLib.file_get_contents(path);
    if (ok)
        GLib.file_set_contents(path, stripPngTextChunks(bytes));
}

function sendLauncherUpdate(bus, appId, props) {
    const variantProps = {};
    for (const [key, [sig, value]] of Object.entries(props))
        variantProps[key] = new GLib.Variant(sig, value);
    bus.emit_signal(
        null,
        '/com/canonical/unity/launcherentry/pictures',
        'com.canonical.Unity.LauncherEntry',
        'Update',
        new GLib.Variant('(sa{sv})', [`application://${appId}`, variantProps])
    );
    bus.flush_sync(null);
}

function applyDeterministicBase(t) {
    t.settings.settings_schema.list_keys().forEach(key => t.settings.reset(key));
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_double('animation-time', 0);
    t.settings.set_int('magnify-duration', 0);
    t.settings.set_boolean('dance-urgent-applications', false);
    t.settings.set_boolean('show-icons-emblems', true);
    t.settings.set_boolean('show-icons-notifications-counter', true);
    t.settings.set_enum('show-apps-action', 1); // launcher
    t.settings.set_enum('dock-position', St.Side.BOTTOM);
    t.settings.set_boolean('magnify-icons', false);
}

function applyCustomProfile(t) {
    applyDeterministicBase(t);
    t.settings.set_boolean('custom-background-color', true);
    t.settings.set_string('background-color', 'rgb(36,31,49)');
    t.settings.set_double('background-opacity', 0.14);
    t.settings.set_string('transparency-mode', 'FIXED');
    t.settings.set_boolean('custom-theme-shrink', true);
    t.settings.set_string('running-indicator-style', 'DOT');
    t.settings.set_int('dash-max-icon-size', 64);
    t.settings.set_boolean('magnify-icons', true);
    t.settings.set_double('magnify-max-scale', 1.3);
    t.settings.set_double('magnify-range-factor', 3.0);
    t.settings.set_double('height-fraction', 0.9);
    t.settings.set_boolean('hide-tooltip', true);
    t.settings.set_string('show-apps-action', 'launcher');
    t.settings.set_boolean('show-apps-at-top', true);
    t.settings.set_boolean('show-mounts', false);
}

const SIDES = {
    bottom: [St.Side.BOTTOM, [0, 500, 1280, 300]],
    left: [St.Side.LEFT, [0, 32, 420, 768]],
    right: [St.Side.RIGHT, [860, 32, 420, 768]],
    top: [St.Side.TOP, [0, 0, 1280, 300]],
};

// Every side with a running app, a badge and a progress bar: at rest, with the
// pointer on an icon, on the Apps button and with an icon's menu open.
async function captureSides(t, screenshot, bus, outDir, prefix) {
    const client = await t.window('xdock-popup-test-00', 'Side Fixture', {width: 400, height: 300});
    client.window.minimize();
    for (const [name, [side, area]] of Object.entries(SIDES)) {
        /* eslint-disable no-await-in-loop -- one state after the other */
        t.settings.set_enum('dock-position', side);
        await verifyDocks(t, [0], `${prefix}: ${name}`);
        await t.move(640, 400);
        sendLauncherUpdate(bus, PINNED_APPS[1], {
            count: ['x', 7], 'count-visible': ['b', true],
        });
        sendLauncherUpdate(bus, PINNED_APPS[2], {
            progress: ['d', 0.65], 'progress-visible': ['b', true],
        });
        await t.until(() => t.icon(PINNED_APPS[0])?.running &&
            t.icon(PINNED_APPS[1])?._notificationBadge?._count === 7 &&
            t.icon(PINNED_APPS[2])?._indicator?._indicators?.some(i => i._progressOverlayArea),
        `${prefix}: ${name} marks`);
        await settleFrames(t);
        const shot = state => captureArea(
            screenshot, outDir, `${prefix}-side-${name}-${state}.png`, ...area);
        await shot('rest');

        await t.move(...t.middle(t.icon(PINNED_APPS[1])));
        await t.wait(450);
        await settleFrames(t);
        await shot('icon');
        await t.move(...t.middle(t.dock.dash.showAppsButton));
        await t.wait(450);
        await settleFrames(t);
        await shot('apps');
        await t.move(640, 400);
        await t.wait(400);
        await settleFrames(t);

        const icon = t.icon(PINNED_APPS[0]);
        await t.click(...t.middle(icon), Clutter.BUTTON_SECONDARY);
        await t.until(() => icon._menu?.isOpen, `${prefix}: ${name} menu`);
        await t.move(640, 780);
        await settleFrames(t);
        await shot('menu');
        await t.key(Clutter.KEY_Escape);
        await t.until(() => !icon._menu?.isOpen, `${prefix}: ${name} menu to close`);
        /* eslint-enable no-await-in-loop */
    }
    sendLauncherUpdate(bus, PINNED_APPS[1], {
        count: ['x', 0], 'count-visible': ['b', false],
    });
    sendLauncherUpdate(bus, PINNED_APPS[2], {
        progress: ['d', 0], 'progress-visible': ['b', false],
    });
    await client.close();
    await settleFrames(t);
}

async function captureSet(t, screenshot, bus, outDir, prefix, configure) {
    configure(t);
    await verifyDocks(t, [0], `${prefix}: bottom initial`);
    await t.until(() => t.icon(PINNED_APPS[0])?.mapped, `${prefix}: pinned icons mapped`);

    // Park pointer away from the dock for resting captures.
    await t.move(10, 50);
    await settleFrames(t);

    // 1. Resting positions: bottom, left, right.
    await captureArea(screenshot, outDir, `${prefix}-bottom-rest.png`, 0, 580, 1280, 220);

    t.settings.set_enum('dock-position', St.Side.LEFT);
    await verifyDocks(t, [0], `${prefix}: left rest`);
    await t.move(640, 400);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-left-rest.png`, 0, 40, 260, 760);

    t.settings.set_enum('dock-position', St.Side.RIGHT);
    await verifyDocks(t, [0], `${prefix}: right rest`);
    await t.move(640, 400);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-right-rest.png`, 1020, 40, 260, 760);

    // Return to bottom for interactive/indicator/launcher states.
    t.settings.set_enum('dock-position', St.Side.BOTTOM);
    await verifyDocks(t, [0], `${prefix}: back to bottom`);
    await t.move(10, 50);
    await settleFrames(t);

    // 2. One icon hovered with magnification 1.3.
    const prevMagnify = t.settings.get_boolean('magnify-icons');
    const prevScale = t.settings.get_double('magnify-max-scale');
    t.settings.set_boolean('magnify-icons', true);
    t.settings.set_double('magnify-max-scale', 1.3);
    await settleFrames(t);
    const hoverIcon = t.icon(PINNED_APPS[1]);
    t.check(!!hoverIcon, `${prefix}: hover target icon exists`);
    const [hx, hy] = t.middle(hoverIcon);
    await t.move(hx, hy);
    await t.wait(350);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-hover-magnify.png`, 0, 560, 1280, 240);
    await t.move(10, 50);
    t.settings.set_boolean('magnify-icons', prevMagnify);
    t.settings.set_double('magnify-max-scale', prevScale);
    await settleFrames(t);

    // 3. Running mark (real window, minimized so background stays clean).
    const client = await t.window('xdock-popup-test-00', 'Picture Fixture', {width: 400, height: 300});
    try {
        await t.until(() => t.icon(PINNED_APPS[0])?.running, `${prefix}: running indicator`);
        client.window.minimize();
        await t.move(10, 50);
        await settleFrames(t);
        await captureArea(screenshot, outDir, `${prefix}-running.png`, 0, 580, 1280, 220);
    } finally {
        await client.close();
    }
    await t.until(() => !t.icon(PINNED_APPS[0])?.running, `${prefix}: running indicator cleared`);
    await settleFrames(t);

    // 4. Badge with a number.
    sendLauncherUpdate(bus, PINNED_APPS[1], {
        count: ['x', 7],
        'count-visible': ['b', true],
    });
    await t.until(() => t.icon(PINNED_APPS[1])?._notificationBadge?._count === 7,
        `${prefix}: badge count 7`);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-badge.png`, 0, 580, 1280, 220);
    sendLauncherUpdate(bus, PINNED_APPS[1], {
        count: ['x', 0],
        'count-visible': ['b', false],
    });
    await t.until(() => !t.icon(PINNED_APPS[1])?._notificationBadge?._count,
        `${prefix}: badge cleared`);
    await settleFrames(t);

    // 5. Progress bar.
    sendLauncherUpdate(bus, PINNED_APPS[2], {
        progress: ['d', 0.65],
        'progress-visible': ['b', true],
    });
    await t.until(() => t.icon(PINNED_APPS[2])?._indicator?._indicators?.some(
        ind => ind._progressOverlayArea), `${prefix}: progress bar`);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-progress.png`, 0, 580, 1280, 220);
    sendLauncherUpdate(bus, PINNED_APPS[2], {
        progress: ['d', 0.0],
        'progress-visible': ['b', false],
    });
    await t.until(() => !t.icon(PINNED_APPS[2])?._indicator?._indicators?.some(
        ind => ind._progressOverlayArea), `${prefix}: progress bar cleared`);
    await settleFrames(t);

    // 6. Urgent (with a minimized window so running+urgent indicator state is active).
    const urgentClient = await t.window('xdock-popup-test-03', 'Urgent Fixture',
        {width: 400, height: 300});
    try {
        await t.until(() => t.icon(PINNED_APPS[3])?.running, `${prefix}: urgent app running`);
        urgentClient.window.minimize();
        sendLauncherUpdate(bus, PINNED_APPS[3], {
            urgent: ['b', true],
        });
        await t.until(() => t.icon(PINNED_APPS[3])?.urgent, `${prefix}: urgent flag set`);
        await t.move(10, 50);
        await settleFrames(t);
        await captureArea(screenshot, outDir, `${prefix}-urgent.png`, 0, 580, 1280, 220);
        sendLauncherUpdate(bus, PINNED_APPS[3], {
            urgent: ['b', false],
        });
        await t.until(() => !t.icon(PINNED_APPS[3])?.urgent, `${prefix}: urgent flag cleared`);
    } finally {
        await urgentClient.close();
    }
    await t.until(() => !t.icon(PINNED_APPS[3])?.running, `${prefix}: urgent app closed`);
    await settleFrames(t);

    // 7. Menu open.
    const menuIcon = t.icon(PINNED_APPS[0]);
    const [mx, my] = t.middle(menuIcon);
    await t.click(mx, my, Clutter.BUTTON_SECONDARY);
    await t.until(() => menuIcon._menu?.isOpen, `${prefix}: icon menu to open`);
    await t.move(10, 50);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-menu.png`, 0, 200, 1280, 600);
    await t.key(Clutter.KEY_Escape);
    await t.until(() => !menuIcon._menu?.isOpen, `${prefix}: icon menu to close`);
    await settleFrames(t);

    // 8. Launcher open.
    const [sx, sy] = t.middle(t.dock.dash.showAppsButton);
    await t.click(sx, sy);
    await t.until(() => t.launcher?.isOpen, `${prefix}: launcher open`);
    await t.move(10, 50);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-launcher-open.png`, 0, 40, 1280, 760);

    // 9. Launcher with a search.
    await t.type('Test 03');
    await t.until(() => t.launcher._entry.get_text() === 'Test 03', `${prefix}: search query`);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-launcher-search.png`, 0, 40, 1280, 760);

    // 10. Launcher with a drawer.
    t.launcher._entry.set_text('');
    await settleFrames(t);
    const drawerRow = await t.until(
        () => t.launcher._drawerRows?.get(DRAWER_ID),
        `${prefix}: drawer row`
    );
    const [dx, dy] = t.middle(drawerRow);
    await t.click(dx, dy);
    await t.move(10, 50);
    await settleFrames(t);
    await captureArea(screenshot, outDir, `${prefix}-launcher-drawer.png`, 0, 40, 1280, 760);

    await t.key(Clutter.KEY_Escape);
    await t.until(() => !t.launcher?.isOpen, `${prefix}: launcher close`);
    await settleFrames(t);
}

export async function run(t) {
    const outDir = GLib.getenv('XDOCK_CHECK_OUT');
    t.check(!!outDir, 'XDOCK_CHECK_OUT must be set');

    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    const folders = new Gio.Settings({schema_id: 'org.gnome.desktop.app-folders'});
    const drawer = new Gio.Settings({
        schema_id: 'org.gnome.desktop.app-folders.folder',
        path: `/org/gnome/desktop/app-folders/folders/${DRAWER_ID}/`,
    });

    const prevAnim = iface.get_boolean('enable-animations');
    const prevBlink = iface.get_boolean('cursor-blink');
    const prevColorScheme = iface.get_string('color-scheme');
    const prevBanners = notifications.get_boolean('show-banners');
    const prevBgOpt = bg.get_string('picture-options');
    const prevBgShade = bg.get_string('color-shading-type');
    const prevBgColor = bg.get_string('primary-color');
    const prevBgColor2 = bg.get_string('secondary-color');
    const prevFavs = global.settings.get_strv('favorite-apps');
    const prevFolders = folders.get_strv('folder-children');
    const prevClockVisible = Main.panel.statusArea.dateMenu.visible;

    // Solid backdrop guarantees uniform pixels behind the dock even if
    // Shell's background actor reloads asynchronously.
    const backdrop = new St.Widget({
        x: 0,
        y: 0,
        width: 1280,
        height: 800,
        style: `background-color: ${WALLPAPER_COLOR};`,
    });
    Main.layoutManager._backgroundGroup.add_child(backdrop);

    const bus = Gio.DBusConnection.new_for_address_sync(
        GLib.getenv('DBUS_SESSION_BUS_ADDRESS'),
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null,
        null
    );
    const screenshot = new Shell.Screenshot();

    try {
        iface.set_boolean('enable-animations', false);
        iface.set_boolean('cursor-blink', false);
        iface.set_string('color-scheme', 'default');
        notifications.set_boolean('show-banners', true);
        bg.set_string('picture-options', 'none');
        bg.set_string('color-shading-type', 'solid');
        bg.set_string('primary-color', WALLPAPER_COLOR);
        bg.set_string('secondary-color', WALLPAPER_COLOR);
        Main.panel.statusArea.dateMenu.hide();

        global.settings.set_strv('favorite-apps', PINNED_APPS);
        drawer.set_string('name', 'Tools');
        drawer.set_boolean('translate', false);
        drawer.set_strv('categories', []);
        drawer.set_strv('apps', DRAWER_APPS);
        folders.set_strv('folder-children', [DRAWER_ID]);

        await settleFrames(t);

        await captureSet(t, screenshot, bus, outDir, 'default', applyDeterministicBase);
        await captureSet(t, screenshot, bus, outDir, 'custom', applyCustomProfile);
        applyDeterministicBase(t);
        await captureSides(t, screenshot, bus, outDir, 'default');
        applyCustomProfile(t);
        await captureSides(t, screenshot, bus, outDir, 'custom');
    } finally {
        backdrop.destroy();
        if (prevClockVisible)
            Main.panel.statusArea.dateMenu.show();
        global.settings.set_strv('favorite-apps', prevFavs);
        folders.set_strv('folder-children', prevFolders);
        iface.set_boolean('enable-animations', prevAnim);
        iface.set_boolean('cursor-blink', prevBlink);
        iface.set_string('color-scheme', prevColorScheme);
        notifications.set_boolean('show-banners', prevBanners);
        bg.set_string('picture-options', prevBgOpt);
        bg.set_string('color-shading-type', prevBgShade);
        bg.set_string('primary-color', prevBgColor);
        bg.set_string('secondary-color', prevBgColor2);
        bus.close_sync(null);
    }
}
