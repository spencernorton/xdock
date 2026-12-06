// Import and call run() from a private headless Shell's test harness. The
// harness must set GNOME_SHELL_DEV_HARNESS=1; never run on a live desktop.
// Supply at least 60 test desktop files in its private XDG_DATA_HOME, named
// xdock-popup-test-*.desktop with Name=Popup Test NN and a symbolic icon.
/* eslint-disable no-await-in-loop -- native input and frame observations must run in order */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const wait = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
const check = (condition, message) => {
    if (!condition)
        throw new Error(message);
};

function pose(actor) {
    const {origin, size} = actor.get_transformed_extents();
    return {x: origin.x + size.width / 2, y: origin.y + size.height / 2, width: size.width};
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const dropLayer = () => Main.uiGroup.get_children().find(actor => actor.name === 'xdock-icon-drop');

async function recordDrop(release, getDockIcon = null) {
    const samples = [];
    let intercepted = false;
    let blendDistance = 0;
    const paintId = global.stage.connect('after-paint', () => {
        const layer = dropLayer();
        if (!layer || layer.opacity === 0)
            return;

        const sample = pose(layer.get_first_child());
        samples.push(sample);
        const dockIcon = getDockIcon?.();
        if (dockIcon?.has_allocation() && dockIcon.get_paint_opacity() > 0)
            blendDistance = Math.max(blendDistance, distance(sample, pose(dockIcon)));
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, sample.x, sample.y);
        intercepted ||= !!picked && layer.contains(picked);
    });
    try {
        release();
        await wait(550);
    } finally {
        global.stage.disconnect(paintId);
    }
    check(!intercepted, 'the settling icon must be transparent to picking');
    check(!dropLayer(), 'the settling icon must be destroyed after the drop');
    check(blendDistance <= 10, `the dock icon must appear only at the end of the glide: ${blendDistance}px`);
    return samples;
}

function checkLanding(samples, destination) {
    check(samples.length >= 3, 'the drop must paint multiple frames');
    const last = samples.at(-1);
    check(samples.slice(1, -1).some(sample => distance(samples[0], sample) > 0.5 &&
        distance(sample, last) > 0.5), 'the drop must paint intermediate positions');
    check(distance(last, pose(destination)) <= 8,
        `the icon must arrive at the receiver: ${JSON.stringify({last, destination: pose(destination)})}`);
}

async function checkDrawerRows(launcher, open) {
    const drawers = launcher._drawers;
    const firstId = drawers.create('Actor Reuse Test One');
    const secondId = drawers.create('Actor Reuse Test Two');
    try {
        await wait(150);
        const first = launcher._drawerRows.get(firstId);
        const second = launcher._drawerRows.get(secondId);
        const allApps = launcher._drawerList.get_last_child();
        check(first && second && allApps !== second, 'two drawers and All Apps are present');
        const draggable = first._draggable;
        let destroyed = false;
        first.connect('destroy', () => {
            destroyed = true;
        });

        const warmResult = launcher._visibleButtons[0];
        launcher.close({animate: false});
        await open();
        check(warmResult && launcher._visibleButtons[0] === warmResult,
            'reopening quickly must reuse cached results');
        check(launcher._drawerRows.get(firstId) === first &&
            launcher._drawerRows.get(secondId) === second, 'reopening must reuse drawer rows');
        first.grab_key_focus();
        const renamed = 'Actor Reuse Test Renamed';
        drawers._folderSettings(firstId).set_string('name', renamed);
        check(drawers.reorder(secondId, firstId), 'the private fixture must reorder');
        await wait(150);
        check(second.get_next_sibling() === first &&
            launcher._drawerList.get_last_child() === allApps, 'the sidebar must reflect folder order');
        check(first.has_key_focus() && first._draggable === draggable,
            'reordering must preserve focus and the draggable');
        check(first.label === renamed && first.accessible_name === renamed,
            'the reused row must refresh its visible and accessible names');

        launcher._openDrawerMenu(first);
        check(launcher._drawerMenuOpen, 'the reused row must open a context menu');
        const drawerMenu = launcher._drawerMenu;
        check(drawers.delete(firstId), 'the private fixture must be deletable');
        await wait(150);
        const detached = !drawerMenu.sourceActor && !drawerMenu.focusActor && !drawerMenu.actor.visible;
        check(destroyed && detached && launcher.isOpen,
            'removing the anchor must detach its context menu without closing the launcher');
        check(launcher._drawerRows.get(secondId) === second, 'removing one row must preserve its sibling');
        launcher._openDrawerMenu(second);
        check(launcher._drawerMenuOpen && launcher._drawerMenu === drawerMenu &&
            drawerMenu.sourceActor === second, 'the shared menu must open from the surviving row');
        launcher._closeDrawerMenu();
    } finally {
        drawers.delete(firstId);
        drawers.delete(secondId);
    }
}

export async function run() {
    check(GLib.getenv('GNOME_SHELL_DEV_HARNESS') === '1', 'private test session required');
    const extension = Main.extensionManager.lookup('xdock@spencercnorton.github.io');
    check(extension?.state === 1, 'XDock must be active');
    const {DockManager} = await import(`file://${extension.path}/docking.js`);
    const manager = DockManager.getDefault();
    const launcher = manager._appLauncher;
    const favorites = global.settings.get_strv('favorite-apps');
    const settings = extension.stateObj.getSettings('org.gnome.shell.extensions.xdock');
    const animationSettings = St.Settings.get();
    const animationProperty = Object.getOwnPropertyDescriptor(animationSettings, 'enable_animations');
    const forcedAnimations = global.force_animations;
    let animations = true;
    Object.defineProperty(animationSettings, 'enable_animations', {get: () => animations, configurable: true});
    const position = settings.get_enum('dock-position');
    const fixed = settings.get_boolean('dock-fixed');
    const dateMenuVisible = Main.panel.statusArea.dateMenu.visible;
    const seat = global.stage.get_context().get_backend().get_default_seat();
    const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const move = (x, y) => pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    const button = state => pointer.notify_button(GLib.get_monotonic_time(), 1, state);
    let pressed = false;
    const release = () => {
        button(Clutter.ButtonState.RELEASED);
        pressed = false;
    };
    let blur = null;
    let note = null;
    const clips = [];
    const result = {drops: []};

    pointer.notify_absolute_motion(GLib.get_monotonic_time(), 600, 400);
    await wait(150);

    try {
        // Software-rendered CI inhibits animations. Exercise both modes in
        // this private session, as the launcher motion probe does.
        global.force_animations = true;
        settings.set_boolean('dock-fixed', true);
        settings.set_enum('dock-position', St.Side.BOTTOM);
        Main.overview.hide();
        Main.panel.statusArea.dateMenu.hide();
        global.settings.set_strv('favorite-apps', ['xdock-popup-test-00.desktop']);
        await wait(500);

        // Reorder within the dock itself. Drag targeting picks with
        // PickMode.ALL, so any actor layered over the icons that still
        // answers a pick (the dock blur's redraw clone did, before it
        // learned not to) silently eats every drop: the drag starts, no
        // placeholder ever appears, and the release just cancels. Assert
        // the whole arc, not only the final order.
        global.settings.set_strv('favorite-apps', [
            'xdock-popup-test-00.desktop', 'xdock-popup-test-01.desktop',
            'xdock-popup-test-02.desktop', 'xdock-popup-test-03.desktop',
        ]);
        await wait(500);
        const dash = manager.mainDock.dash;
        const dockIcons = dash.getAppIcons();
        check(dockIcons.length >= 3, 'reorder needs at least three dock icons');
        const draggedId = dockIcons[0].app.get_id();
        const [rx, ry] = dockIcons[0].get_transformed_position();
        const startX = rx + dockIcons[0].width / 2;
        const startY = ry + dockIcons[0].height / 2;
        const [tx2, ty2] = dockIcons[2].get_transformed_position();
        const endX = tx2 + dockIcons[2].width / 2 + 10;
        const endY = ty2 + dockIcons[2].height / 2;
        move(startX, startY);
        await wait(120);
        pressed = true;
        button(Clutter.ButtonState.PRESSED);
        await wait(120);
        for (let step = 1; step <= 10; step++) {
            move(startX + (endX - startX) * step / 10,
                startY + (endY - startY) * step / 10);
            // eslint-disable-next-line no-await-in-loop -- ordered native input
            await wait(40);
        }
        check(!!dockIcons[0]._dragging, 'dock icon drag must start');
        check(!!dash._dragPlaceholder, 'drag over the dock must show a placeholder');
        // Shell's placeholder includes the source icon. Removing that icon
        // shifts a later drop slot left by one; the live layout can put the
        // placeholder before or after the target icon's center.
        const before = global.settings.get_strv('favorite-apps');
        const originalIndex = before.indexOf(draggedId);
        const dropIndex = dash._dragPlaceholderPos - (originalIndex < dash._dragPlaceholderPos ? 1 : 0);
        check(dropIndex !== originalIndex, 'the reorder gesture must target a different slot');
        const expectedOrder = before.filter(id => id !== draggedId);
        expectedOrder.splice(dropIndex, 0, draggedId);
        const getReorderedImage = () => dash.getAppIcons()
            .find(icon => icon.app.get_id() === draggedId)?.getDragActorSource();
        const reorderFrames = await recordDrop(release, getReorderedImage);
        check(JSON.stringify(global.settings.get_strv('favorite-apps')) === JSON.stringify(expectedOrder),
            'drop must move the favorite to the placeholder position');
        checkLanding(reorderFrames, getReorderedImage());
        result.reorder = {frames: reorderFrames.length};

        // Shell's dash can fire a pending show-label timeout at an item it has
        // just removed; the label outlives its item until an idle. Showing or
        // placing that label must leave the destroyed item alone: touching it
        // is a critical, and this session treats criticals as fatal.
        const removed = dash._box.get_children().find(item => item.child?.app && item.showLabel);
        removed.destroy();
        removed.showLabel();
        removed.syncLabelPosition();
        dash._queueRedisplay();
        await wait(300);
        result.labelAfterDestroy = 'pass';
        global.settings.set_strv('favorite-apps', ['xdock-popup-test-00.desktop']);
        await wait(500);

        const open = async () => {
            launcher.open(manager.mainDock.dash.showAppsButton);
            await wait(200);
            launcher._entry.set_text('Popup Test');
            await wait(200);
            check(launcher._visibleButtons.length >= 60, '60 private test applications required');
            // Every match is shown, with no "Showing N of M" line under them.
            check(launcher._visibleButtons.length === 80,
                `all 80 matching applications must be shown: ${launcher._visibleButtons.length}`);
            check(launcher._statusLabel.text === '',
                `an ordinary result set has no status line: ${launcher._statusLabel.text}`);
        };
        await open();
        const helper = launcher._menu.box.get_children()
            .find(actor => actor.constructor.name === 'XDockWholeSurfaceRedraw');
        check(helper?.width === launcher._menu.box.width &&
            helper.height === launcher._menu.box.height, 'helper must cover the popup');
        const first = launcher._visibleButtons[0];
        const [x, y] = first.get_transformed_position();
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.ALL,
            x + first.width / 2, y + first.height / 2);
        check(first === picked || first.contains(picked), 'helper must not intercept grid picking');

        launcher._showHoverLabel(first);
        check(launcher._hoverLabel.visible, 'label must show');
        const adjustment = launcher._scrollView.vadjustment;
        check(adjustment.upper > adjustment.page_size, 'fixture must scroll');
        adjustment.value = 80;
        check(!launcher._hoverLabel.visible, 'scroll must hide the floating label');
        adjustment.value = 0;
        launcher._showHoverLabel(first);
        launcher._menu.close(0);
        check(!launcher._hoverLabel.visible, 'native close must hide the floating label');
        result.labels = 'pass';
        await open();

        // A result's context menu must close when one of its items is chosen,
        // even when that item changes the launcher's own catalog. "Pin to
        // Dock" does: the deferred re-render used to run inside the menu's
        // close() and destroy the menu before Shell's menu manager had popped
        // its grab. Every later result menu then stayed on screen after a
        // choice or a click elsewhere in the grid.
        const secondary = async (px, py) => {
            move(px, py);
            await wait(120);
            pointer.notify_button(GLib.get_monotonic_time(), 3, Clutter.ButtonState.PRESSED);
            await wait(60);
            pointer.notify_button(GLib.get_monotonic_time(), 3, Clutter.ButtonState.RELEASED);
            await wait(300);
        };
        const primary = async (px, py) => {
            move(px, py);
            await wait(120);
            button(Clutter.ButtonState.PRESSED);
            await wait(60);
            button(Clutter.ButtonState.RELEASED);
            await wait(500);
        };
        const middle = actor => {
            const [ax, ay] = actor.get_transformed_position();
            return [ax + actor.width / 2, ay + actor.height / 2];
        };
        const shownAppMenus = () => Main.uiGroup.get_children()
            .filter(actor => actor.has_style_class_name?.('dock-app-menu') && actor.visible).length;
        const launcherGrabs = Main.modalCount;
        const pinnedBefore = new Set(global.settings.get_strv('favorite-apps'));
        const unpinned = launcher._visibleButtons.find(item => !pinnedBefore.has(item.app.get_id()));
        await secondary(...middle(unpinned));
        check(launcher._iconMenuOpen && shownAppMenus() === 1, 'right-click must open the result menu');
        const pinItem = unpinned._menu._getMenuItems()
            .find(item => item.label?.text === 'Pin to Dock' && item.visible);
        check(pinItem, 'an unpinned result must offer Pin to Dock');
        await primary(...middle(pinItem));
        check(global.settings.get_strv('favorite-apps').includes(unpinned.app.get_id()),
            'Pin to Dock must pin the application');
        check(!launcher._iconMenuOpen && shownAppMenus() === 0 && Main.modalCount === launcherGrabs,
            `choosing an item must close its menu: ${shownAppMenus()} menus, ${Main.modalCount} grabs`);
        check(launcher.isOpen, 'closing a result menu must leave the launcher open');
        const later = launcher._visibleButtons[2];
        await secondary(...middle(later));
        check(launcher._iconMenuOpen && shownAppMenus() === 1, 'a later result menu must open');
        await primary(...middle(launcher._visibleButtons[20]));
        check(!launcher._iconMenuOpen && shownAppMenus() === 0 && Main.modalCount === launcherGrabs,
            `a click in the grid must close a later result menu: ${shownAppMenus()} menus`);
        result.resultMenus = 'pass';
        launcher.close({animate: false});
        global.settings.set_strv('favorite-apps', [...pinnedBefore]);
        await wait(400);
        await open();

        // When Blur my Shell is included in the private session, observe its
        // real popup blur surface rather than substituting a test effect.
        blur = Main.uiGroup.get_children()
            .find(actor => actor.name === 'bms-popup-blurred-widget' && actor.visible);
        if (blur) {
            const Note = GObject.registerClass(class PopupInteractionClipNote extends Clutter.Effect {
                vfunc_paint(node, context, flags) {
                    const clip = context.get_redraw_clip();
                    const [bx, by] = blur.get_transformed_position();
                    const [width, height] = blur.get_transformed_size();
                    const rect = new Mtk.Rectangle({
                        x: Math.ceil(bx), y: Math.ceil(by),
                        width: Math.floor(bx + width) - Math.ceil(bx),
                        height: Math.floor(by + height) - Math.ceil(by),
                    });
                    clips.push(clip === null || clip.contains_rectangle(rect) === Mtk.RegionOverlap.IN);
                    super.vfunc_paint(node, context, flags);
                }
            });
            note = new Note();
            blur.add_effect(note);
            await wait(300);
            clips.length = 0;
            for (const icon of launcher._visibleButtons.slice(0, 6)) {
                const [ix, iy] = icon.get_transformed_position();
                move(ix + icon.width / 2, iy + icon.height / 2);
                await wait(100);
            }
            for (const value of [40, 80, 120, 0]) {
                adjustment.value = value;
                await wait(100);
            }
            await wait(300);
            check(clips.length > 0 && clips.every(Boolean), 'popup blur must receive whole-surface redraws');
            result.blurFrames = clips.length;
            blur.remove_effect(note);
            note = null;
        } else {
            result.blurFrames = 'not tested: no popup blur provider';
        }

        move(100, 100);
        global.stage.set_key_focus(null);
        await wait(500);
        let idleFrames = 0;
        const frameId = global.stage.connect('after-paint', () => idleFrames++);
        await wait(1000);
        global.stage.disconnect(frameId);
        check(idleFrames === 0, 'an idle popup must stop redrawing');
        result.idleFrames = idleFrames;

        await checkDrawerRows(launcher, open);
        result.drawerRows = 'pass';

        const drawerId = launcher._drawers.create('Drop Animation Test');
        const accessibility = St.ReducedMotion
            ? new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'}) : null;
        const previousMotion = accessibility?.get_string('reduced-motion');
        try {
            await wait(150);
            const row = launcher._drawerRows.get(drawerId);
            const dropIntoDrawer = async icon => {
                const from = pose(icon.getDragActorSource());
                move(from.x, from.y);
                await wait(60);
                pressed = true;
                button(Clutter.ButtonState.PRESSED);
                await wait(60);
                move(from.x - 25, from.y + 25);
                await wait(100);
                check(launcher._draggingIcon === icon, 'native gesture must pick up the drawer app');
                const to = pose(row);
                move(to.x + 30, to.y);
                await wait(100);
                check(row.has_style_class_name('drop-target'), 'the drawer must advertise the drop');
                const start = pose(icon._draggable._dragActor);
                const frames = await recordDrop(release);
                check(launcher.isOpen, 'filing an app must keep the launcher open');
                check(!row.has_style_class_name('drop-target') && !row.has_style_class_name('drop-received'),
                    'drawer feedback must clear after the drop');
                return {frames, start};
            };
            const firstApp = launcher._visibleButtons[0];
            const {frames, start} = await dropIntoDrawer(firstApp);
            checkLanding(frames, row);
            check(distance(frames[0], start) <= 6, 'the flight must start at the painted drag sprite');
            check(frames.at(-1).width < frames[0].width * 0.5, 'the drawer must absorb the shrinking icon');
            check(launcher._drawers.appIds(drawerId).includes(firstApp.app.get_id()),
                'the animated drop must file the app');
            const duplicate = await dropIntoDrawer(firstApp);
            check(duplicate.frames.length === 0, 'a duplicate drop must not play a success animation');

            if (accessibility)
                accessibility.set_string('reduced-motion', 'reduce');
            else
                animations = false;
            await wait(150);
            const secondApp = launcher._visibleButtons[1];
            const reduced = await dropIntoDrawer(secondApp);
            check(reduced.frames.length === 0 &&
                launcher._drawers.appIds(drawerId).includes(secondApp.app.get_id()),
            'reduced motion must still file the app immediately without a flight');
            result.drawerDrop = {frames: frames.length, reducedMotion: 'pass', duplicate: 'pass'};
        } finally {
            accessibility?.set_string('reduced-motion', previousMotion);
            animations = true;
            launcher._drawers.delete(drawerId);
            await wait(200);
        }

        move(100, 100);
        global.stage.set_key_focus(null);
        await wait(420);
        let drawerIdleFrames = 0;
        const drawerPaintId = global.stage.connect('after-paint', () => drawerIdleFrames++);
        await wait(500);
        global.stage.disconnect(drawerPaintId);
        check(drawerIdleFrames === 0, 'a settled drawer drop must stop redrawing');

        // Normal handoff, immediate release, and a vertical dock. A quick
        // release deliberately arrives without an intermediate hover frame.
        for (const [side, fast] of [[St.Side.BOTTOM, false], [St.Side.BOTTOM, true], [St.Side.LEFT, true]]) {
            launcher.close({animate: false});
            settings.set_enum('dock-position', side);
            await wait(400);
            await open();
            const pinned = new Set(global.settings.get_strv('favorite-apps'));
            const icon = launcher._visibleButtons.find(item => !pinned.has(item.app.get_id()));
            const appId = icon.app.get_id();
            const [ix, iy] = icon.get_transformed_position();
            move(ix + icon.width / 2, iy + icon.height / 2);
            await wait(60);
            pressed = true;
            button(Clutter.ButtonState.PRESSED);
            await wait(60);
            move(ix + icon.width / 2 - 30, iy + icon.height / 2 + 30);
            await wait(120);
            check(launcher._draggingIcon === icon, 'native gesture must start the drag');
            const box = manager.mainDock.dash._box;
            const [dx, dy] = box.get_transformed_position();
            move(dx + (side === St.Side.BOTTOM ? 10 : box.width / 2),
                dy + (side === St.Side.BOTTOM ? box.height / 2 : 10));
            if (!fast)
                await wait(200);
            const getDockImage = () => manager.mainDock.dash.getAppIcons()
                .find(item => item.app.get_id() === appId)?.getDragActorSource();
            const frames = await recordDrop(release, getDockImage);
            check(global.settings.get_strv('favorite-apps').includes(appId), 'drop must pin the application');
            check(!launcher.isOpen, 'successful dock drop must close the launcher');
            check(!launcher._draggingIcon && !launcher._dragCloseId && launcher._idleSources.size === 0,
                'drag completion must release sources and callbacks');
            checkLanding(frames, getDockImage());
            result.drops.push({side, fast, pinned: true, frames: frames.length});
        }
        check(launcher._buttonsById.size > 0, 'the closed launcher must initially keep a warm cache');
        await wait(3400);
        check(launcher._buttonsById.size === 0 && launcher._visibleButtons.length === 0 &&
            launcher._grid.get_n_children() === 0, 'an idle closed launcher must release the result actors');
        result.closedCache = 'pass';
        return result;
    } finally {
        if (pressed)
            button(Clutter.ButtonState.RELEASED);
        if (note)
            blur.remove_effect(note);
        launcher.close({animate: false});
        if (animationProperty)
            Object.defineProperty(animationSettings, 'enable_animations', animationProperty);
        else
            delete animationSettings.enable_animations;
        global.force_animations = forcedAnimations;
        global.settings.set_strv('favorite-apps', favorites);
        settings.set_enum('dock-position', position);
        settings.set_boolean('dock-fixed', fixed);
        Main.panel.statusArea.dateMenu.visible = dateMenuVisible;
        await wait(700);
    }
}
