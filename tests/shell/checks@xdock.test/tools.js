// What every check in tests/shell/checks gets as its only argument.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as ExtensionUtils from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const XDOCK = 'xdock@spencercnorton.github.io';

export const wait = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});

export function check(condition, message) {
    if (!condition)
        throw new Error(message);
}

export function equal(actual, expected, message) {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    check(a === b, `${message}: got ${a}, expected ${b}`);
}

/**
 * Wait until a condition holds, checking it every 20 ms.
 *
 * @param {Function} condition returns something true when done
 * @param {string} message what was waited for, for the failure
 * @param {number} timeout milliseconds
 * @returns {Promise} what the condition returned
 */
export async function until(condition, message, timeout = 5000) {
    const end = GLib.get_monotonic_time() + timeout * 1000;
    for (;;) {
        const value = condition();
        if (value)
            return value;
        if (GLib.get_monotonic_time() > end)
            throw new Error(`timed out waiting for ${message}`);
        // eslint-disable-next-line no-await-in-loop -- polling
        await wait(20);
    }
}

export async function createTools() {
    // On a busy computer the desktop is up before its add-ons are.
    const {ACTIVE, ERROR, OUT_OF_DATE} = ExtensionUtils.ExtensionState;
    const extension = await until(() => {
        const found = Main.extensionManager.lookup(XDOCK);
        // While it loads, its state is ERROR without a message.
        return (found?.state === ACTIVE || found?.state === OUT_OF_DATE ||
            (found?.state === ERROR && found.error)) && found;
    }, 'XDock to load', 15000);
    check(extension.state === ACTIVE, `XDock is not active: ${extension.error}`);
    const load = name => import(`file://${extension.path}/${name}`);
    const {DockManager} = await load('docking.js');
    const seat = global.stage.get_context().get_backend().get_default_seat();
    const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    const now = () => GLib.get_monotonic_time();
    const clients = [];

    // The first key of a new keyboard makes Mutter read its shortcuts again, and
    // until then it can miss one.
    for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
        keyboard.notify_keyval(now(), Clutter.KEY_Shift_L, state);
    await wait(200);

    Main.overview.hide();
    await until(() => !Main.overview.visible && !Main.overview.animationInProgress,
        'the overview to close');
    await until(() => DockManager.getDefault()?.mainDock?.dash.getAppIcons().length,
        'the dock to show an app');

    const tools = {
        wait, check, equal, until, load, extension,
        settings: extension.stateObj.getSettings('org.gnome.shell.extensions.xdock'),
        get manager() {
            return DockManager.getDefault();
        },
        get dock() {
            return DockManager.getDefault()?.mainDock ?? null;
        },
        get launcher() {
            return DockManager.getDefault()._appLauncher;
        },
        // The dock's icon for a desktop id.
        icon: id => tools.dock.dash.getAppIcons().find(icon => icon.app.get_id() === id) ?? null,
        middle(actor) {
            const [x, y] = actor.get_transformed_position();
            const [width, height] = actor.get_transformed_size();
            return [x + width / 2, y + height / 2];
        },
        async move(x, y) {
            pointer.notify_absolute_motion(now(), x, y);
            await wait(60);
        },
        async click(x, y, button = Clutter.BUTTON_PRIMARY) {
            await tools.move(x, y);
            pointer.notify_button(now(), button, Clutter.ButtonState.PRESSED);
            await wait(40);
            pointer.notify_button(now(), button, Clutter.ButtonState.RELEASED);
            await wait(80);
        },
        // Wheel steps, up is negative. A finger swipe is smooth(dx, dy).
        async scroll(steps, direction = null) {
            const dir = direction ??
                (steps < 0 ? Clutter.ScrollDirection.UP : Clutter.ScrollDirection.DOWN);
            for (let i = 0; i < Math.abs(steps); i++) {
                pointer.notify_discrete_scroll(now(), dir, Clutter.ScrollSource.WHEEL);
                // eslint-disable-next-line no-await-in-loop -- ordered input
                await wait(30);
            }
        },
        async smooth(dx, dy, finish = Clutter.ScrollFinishFlags.NONE) {
            pointer.notify_scroll_continuous(now(), dx, dy,
                Clutter.ScrollSource.FINGER, finish);
            await wait(30);
        },
        press(keyval) {
            keyboard.notify_keyval(now(), keyval, Clutter.KeyState.PRESSED);
        },
        release(keyval) {
            keyboard.notify_keyval(now(), keyval, Clutter.KeyState.RELEASED);
        },
        // key(Clutter.KEY_Return) or key(Clutter.KEY_1, Clutter.KEY_Super_L)
        async key(keyval, ...modifiers) {
            for (const modifier of modifiers)
                keyboard.notify_keyval(now(), modifier, Clutter.KeyState.PRESSED);
            keyboard.notify_keyval(now(), keyval, Clutter.KeyState.PRESSED);
            await wait(20);
            keyboard.notify_keyval(now(), keyval, Clutter.KeyState.RELEASED);
            for (const modifier of modifiers.reverse())
                keyboard.notify_keyval(now(), modifier, Clutter.KeyState.RELEASED);
            await wait(40);
        },
        async type(text) {
            for (const letter of text)
                // eslint-disable-next-line no-await-in-loop -- ordered input
                await tools.key(Clutter.unicode_to_keysym(letter.codePointAt(0)));
        },
        // A real window of its own process. The app id is a desktop fixture,
        // such as xdock-popup-test-00. Returns {window, close()}.
        async window(appId, title = appId, {width = 640, height = 480} = {}) {
            const before = new Set(global.get_window_actors().map(actor => actor.meta_window));
            const client = Gio.Subprocess.new(['gjs', '-m',
                GLib.getenv('XDOCK_CHECK_CLIENT'), appId, title, `${width}`, `${height}`],
            Gio.SubprocessFlags.NONE);
            clients.push(client);
            const window = await until(() => global.get_window_actors()
                .map(actor => actor.meta_window)
                .find(w => !before.has(w) && w.get_title() === title),
            `the window ${title}`, 15000);
            await until(() => Shell.WindowTracker.get_default().get_window_app(window),
                `the app of ${title}`);
            return {
                window,
                close: async () => {
                    client.force_exit();
                    await until(() => !global.get_window_actors()
                        .some(actor => actor.meta_window === window), `${title} to close`);
                },
            };
        },
        cleanup() {
            clients.forEach(client => client.force_exit());
            tools.settings.settings_schema.list_keys().forEach(key => tools.settings.reset(key));
            pointer.run_dispose();
            keyboard.run_dispose();
        },
    };
    return tools;
}
