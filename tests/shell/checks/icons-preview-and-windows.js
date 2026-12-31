// Window preview close-button reactivity, isolate-workspaces window cycling,
// and app menu max-height across all four dock sides.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const APP = 'xdock-popup-test-00';
const APP_ID = `${APP}.desktop`;
const activateNow = win => Main.activateWindow(win, global.display.get_current_time_roundtrip());

// Spawn a GTK4 window with an attached modal transient dialog so the parent
// window cannot be closed via the preview close button (_windowCanClose === false).
async function spawnWindowWithDialog(t, appId, title, dialogTitle) {
    const before = new Set(global.get_window_actors().map(a => a.meta_window));
    const script = `
        import GLib from 'gi://GLib';
        import Gtk from 'gi://Gtk?version=4.0';
        GLib.set_prgname(${JSON.stringify(appId)});
        const app = new Gtk.Application();
        app.connect('activate', () => {
            const win = new Gtk.ApplicationWindow({
                application: app, title: ${JSON.stringify(title)},
                default_width: 400, default_height: 300,
            });
            const dlg = new Gtk.Window({
                transient_for: win, modal: true, title: ${JSON.stringify(dialogTitle)},
                default_width: 200, default_height: 150,
            });
            win.present();
            dlg.present();
        });
        app.run([]);
    `;
    const helperPath = GLib.build_filenamev([GLib.get_tmp_dir(), `xdock-dialog-${GLib.get_monotonic_time()}.js`]);
    GLib.file_set_contents(helperPath, script);
    const proc = Gio.Subprocess.new(['gjs', '-m', helperPath], Gio.SubprocessFlags.NONE);

    const win = await t.until(() => global.get_window_actors()
        .map(a => a.meta_window)
        .find(w => !before.has(w) && w.get_title() === title),
    `parent window ${title}`, 15000);
    await t.until(() => {
        let ready = false;
        win.foreach_transient(tr => {
            if (tr.get_compositor_private()?.mapped)
                ready = true;
        });
        return ready;
    }, `transient dialog on ${title}`, 10000);

    return {
        window: win,
        close: async () => {
            proc.force_exit();
            GLib.unlink(helperPath);
            await t.until(() => !global.get_window_actors().some(a => a.meta_window === win),
                `${title} to close`);
        },
    };
}

export async function run(t) {
    const appSwitcher = new Gio.Settings({schema_id: 'org.gnome.shell.app-switcher'});
    const prevCurrentWsOnly = appSwitcher.get_boolean('current-workspace-only');
    const clients = [];
    const closeAll = async () => {
        const now = global.display.get_current_time_roundtrip();
        for (const c of clients) {
            if (global.get_window_actors().some(a => a.meta_window === c.window))
                c.window.delete(now);
        }
        await t.wait(100);
        while (clients.length) {
            const c = clients.pop();
            // eslint-disable-next-line no-await-in-loop -- sequential cleanup
            await c.close().catch(() => {});
        }
    };

    try {
        // --- Item 6: app menu height uses XDock's own dock on all four sides ---
        t.settings.set_boolean('dock-fixed', false);
        t.settings.set_boolean('autohide', true);
        t.settings.set_boolean('intellihide', false);
        t.settings.set_int('dash-max-icon-size', 64);
        await t.wait(300);

        for (const side of [St.Side.BOTTOM, St.Side.TOP, St.Side.LEFT, St.Side.RIGHT]) {
            t.settings.set_enum('dock-position', side);
            // eslint-disable-next-line no-await-in-loop -- wait for dock rebuild
            await t.wait(350);
            // eslint-disable-next-line no-await-in-loop -- wait for icon
            const icon = await t.until(() => t.icon(APP_ID), `icon on side ${side}`);
            const dock = t.dock;
            dock._animateIn(0, 0);
            // eslint-disable-next-line no-await-in-loop -- wait for dock layout
            await t.wait(150);

            // Ensure app menu height reads XDock's own dock, not Main.overview.dash.
            const prevDashDesc = Object.getOwnPropertyDescriptor(Main.overview, 'dash');
            Object.defineProperty(Main.overview, 'dash', {
                value: {height: 1},
                configurable: true,
            });
            try {
                icon.popupMenu();
                // eslint-disable-next-line no-await-in-loop -- wait for menu open
                await t.until(() => icon._menu?.isOpen, `app menu open on side ${side}`);
            } finally {
                if (prevDashDesc)
                    Object.defineProperty(Main.overview, 'dash', prevDashDesc);
                else
                    delete Main.overview.dash;
            }

            const monitorIndex = Main.layoutManager.findIndexForActor(icon);
            const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            const style = icon._menu.actor.get_style() ?? '';
            const match = style.match(/max-height:\s*(\d+)px/);
            t.check(Boolean(match), `menu must set max-height on side ${side}, style=${style}`);
            const maxHeightPx = Number(match[1]) * scaleFactor;
            const verticalMargins = icon._menu.actor.margin_top + icon._menu.actor.margin_bottom;
            const dockHeight = dock._box?.height || dock.height;
            const isHorizontal = side === St.Side.TOP || side === St.Side.BOTTOM;

            if (isHorizontal) {
                t.check(dockHeight > 40, `dock height should be real (${dockHeight})`);
                const expectedMax = workArea.height - dockHeight - verticalMargins;
                t.check(maxHeightPx <= expectedMax + 4,
                    `side ${side}: menu max-height (${maxHeightPx}) must subtract XDock height (${dockHeight}), expected <= ${expectedMax}`);
            } else {
                const expectedMin = workArea.height - verticalMargins - 10;
                t.check(maxHeightPx >= expectedMin,
                    `side ${side}: vertical dock menu max-height (${maxHeightPx}) must use workArea height, expected >= ${expectedMin}`);
            }

            icon._menu.close();
            // eslint-disable-next-line no-await-in-loop -- wait for close
            await t.wait(150);
        }

        // Restore fixed bottom dock for the remaining checks.
        t.settings.set_enum('dock-position', St.Side.BOTTOM);
        t.settings.set_boolean('dock-fixed', true);
        t.settings.set_int('dash-max-icon-size', 48);
        await t.wait(350);

        // --- Item 4: invisible preview close button must not take clicks ---
        const wDlg = await spawnWindowWithDialog(t, APP, 'Preview Dialog Parent', 'Preview Modal');
        clients.push(wDlg);
        const wOther = await t.window(APP, 'Preview Other');
        clients.push(wOther);
        await t.until(() => wOther.window.get_compositor_private()?.mapped,
            'other window mapped');
        activateNow(wOther.window);
        await t.until(() => global.display.focus_window === wOther.window, 'other window focused');

        const icon = await t.until(() => t.icon(APP_ID), 'app icon for previews');
        icon._windowPreviews();
        await t.until(() => icon._previewMenu?.isOpen, 'preview menu to open');
        await t.wait(200);

        const items = icon._previewMenu._previewBox._getMenuItems();
        const dialogItem = items.find(i => i._window === wDlg.window);
        const otherItem = items.find(i => i._window === wOther.window);
        t.check(dialogItem && otherItem, 'both preview items must exist');

        // Before hover, close buttons must be hidden and non-reactive.
        t.equal(otherItem.closeButton.visible, false,
            'unhovered close button must start hidden');
        t.equal(otherItem.closeButton.reactive, false,
            'unhovered close button must start non-reactive');
        t.equal(dialogItem.closeButton.visible, false,
            'unclosable close button must start hidden');
        t.equal(dialogItem.closeButton.reactive, false,
            'unclosable close button must start non-reactive');

        // Hovering and leaving a closable preview shows and then hides + disables reactivity.
        const [ox, oy] = t.middle(otherItem);
        await t.move(ox, oy);
        await t.until(() => otherItem.closeButton.visible && otherItem.closeButton.reactive,
            'hovered closable close button to become visible and reactive');
        await t.move(10, 10);
        await t.until(() => !otherItem.closeButton.visible && !otherItem.closeButton.reactive,
            'left close button to become hidden and non-reactive');

        // Clicking the close-button corner of an unclosable preview (button invisible)
        // must activate that window rather than closing it.
        const [bx, by] = dialogItem._cloneBin.get_transformed_position();
        const [bw] = dialogItem._cloneBin.get_transformed_size();
        const onLeft = Meta.prefs_get_button_layout().left_buttons.includes(Meta.ButtonFunction.CLOSE);
        const cornerX = onLeft ? bx + 6 : bx + bw - 6;
        const cornerY = by + 6;
        await t.click(cornerX, cornerY);

        await t.until(() => !icon._previewMenu.isOpen, 'preview menu to close after click');
        t.check(global.get_window_actors().some(a => a.meta_window === wDlg.window),
            'clicking corner without visible close button must not close window');
        const focused = global.display.focus_window;
        t.check(focused === wDlg.window || focused?.get_transient_for() === wDlg.window,
            `clicking corner without visible close button must activate window, got ${focused?.get_title()}`);

        await closeAll();
        await t.wait(200);

        // --- Item 5: cycling windows respects isolate-workspaces ---
        appSwitcher.set_boolean('current-workspace-only', true);
        t.settings.set_boolean('isolate-workspaces', true);
        t.settings.set_enum('click-action', 3); // CYCLE_WINDOWS
        await t.wait(200);

        const wsManager = global.workspace_manager;
        const ws0 = wsManager.get_workspace_by_index(0);
        ws0.activate(global.get_current_time());
        await t.until(() => wsManager.get_active_workspace_index() === 0, 'workspace 0 active');

        const w0a = await t.window(APP, 'WS0 A');
        clients.push(w0a);
        const w0b = await t.window(APP, 'WS0 B');
        clients.push(w0b);
        await t.until(() => w0b.window.get_compositor_private()?.mapped, 'WS0 B mapped');

        if (wsManager.n_workspaces < 2)
            wsManager.append_new_workspace(false, global.get_current_time());
        const ws1 = wsManager.get_workspace_by_index(1);
        ws1.activate(global.get_current_time());
        await t.until(() => wsManager.get_active_workspace_index() === 1, 'workspace 1 active for setup');
        const w1a = await t.window(APP, 'WS1 A');
        clients.push(w1a);
        const w1b = await t.window(APP, 'WS1 B');
        clients.push(w1b);
        await t.until(() => w1b.window.get_compositor_private()?.mapped, 'WS1 B mapped');

        // Focus a window on workspace 0, then cycle once to populate the 3-second cache.
        ws0.activate(global.display.get_current_time_roundtrip());
        activateNow(w0a.window);
        const cycleIcon = await t.until(() => t.icon(APP_ID), 'icon on ws0');
        await t.until(() => cycleIcon.focused && cycleIcon.windowsCount === 2,
            `ws0 app focused=${cycleIcon.focused} count=${cycleIcon.windowsCount} focus=${global.display.focus_window?.get_title()} ws=${wsManager.get_active_workspace_index()}`);
        cycleIcon.activate(1);
        await t.wait(100);

        // Immediately switch to workspace 1 (same window count: 2) and cycle again.
        ws1.activate(global.display.get_current_time_roundtrip());
        await t.until(() => wsManager.get_active_workspace_index() === 1, 'workspace 1 active');
        activateNow(w1a.window);
        await t.until(() => cycleIcon.focused && cycleIcon.windowsCount === 2,
            'ws1 app focused with 2 windows');

        const seen = new Set();
        for (let i = 0; i < 2; i++) {
            cycleIcon.activate(1);
            // eslint-disable-next-line no-await-in-loop -- sequential cycling
            await t.wait(120);
            t.equal(wsManager.get_active_workspace_index(), 1,
                'cycling on workspace 1 must stay on workspace 1');
            t.check(global.display.focus_window?.get_workspace() === ws1,
                `cycling on workspace 1 must only activate ws1 windows, got ${global.display.focus_window?.get_title()}`);
            seen.add(global.display.focus_window);
        }
        t.check(seen.has(w1a.window) && seen.has(w1b.window),
            'cycling on workspace 1 must visit both workspace 1 windows');
    } finally {
        global.workspace_manager.get_workspace_by_index(0)?.activate(
            global.display.get_current_time_roundtrip());
        await t.wait(50);
        await closeAll();
        appSwitcher.set_boolean('current-workspace-only', prevCurrentWsOnly);
    }
}
