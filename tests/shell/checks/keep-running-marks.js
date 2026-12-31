// timeout: 60
// Default running marks: one mark per window up to its limit, focus changes
// the focused highlight, and all marks disappear with the last window.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const APP_A = 'xdock-popup-test-00';
const APP_A_ID = `${APP_A}.desktop`;
const APP_B = 'xdock-popup-test-01';
const APP_B_ID = `${APP_B}.desktop`;
const LIMIT = 4;

function activeRunningClasses(icon) {
    const classes = [];
    for (let i = 1; i <= 5; i++) {
        if (icon.has_style_class_name(`running${i}`))
            classes.push(`running${i}`);
    }
    return classes;
}

function getRunningIndicator(icon) {
    return icon._indicator?._indicators?.find(ind => '_style' in ind) ?? null;
}

function markVisible(icon) {
    const indicator = getRunningIndicator(icon);
    if (indicator?._area)
        return indicator._area.visible && indicator._area.opacity > 0;
    return icon._dot.visible;
}

function gpuShapeCount(icon) {
    const indicator = getRunningIndicator(icon);
    if (!indicator?._area)
        return null;
    const data = indicator._resolvePaintData(64, 64);
    return data?.shapes?.length ?? 0;
}

async function openReadyWindow(t, appId, title, list) {
    const client = await t.window(appId, title);
    list.push(client);
    await t.until(() => client.window.get_compositor_private()?.mapped &&
        client.window.get_frame_rect().width > 0, `${title} mapped`);
    return client;
}

export async function run(t) {
    const windowsA = [];
    const windowsB = [];

    try {
        t.settings.set_boolean('dock-fixed', true);
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');

        const iconA = await t.until(() => t.icon(APP_A_ID), 'app A icon');
        const iconB = await t.until(() => t.icon(APP_B_ID), 'app B icon');

        // Not running initially.
        t.equal(iconA.running, false, 'app A starts stopped');
        t.equal(iconA.focused, false, 'app A starts unfocused');
        t.equal(activeRunningClasses(iconA), [], 'no running class before launch');
        t.equal(markVisible(iconA), false, 'running mark hidden before launch');

        // Open 1..5 windows and verify the mark tracks each window up to limit 4.
        for (let count = 1; count <= 5; count++) {
            // eslint-disable-next-line no-await-in-loop -- sequential window creation
            await openReadyWindow(t, APP_A, `Mark A ${count}`, windowsA);
            const capped = Math.min(count, LIMIT);
            // eslint-disable-next-line no-await-in-loop -- wait per window
            await t.until(() => iconA.running && iconA.windowsCount === count &&
                iconA.has_style_class_name(`running${capped}`),
            `running mark for ${count} window(s)`);
            t.equal(activeRunningClasses(iconA), [`running${capped}`],
                `exactly running${capped} class for ${count} window(s)`);
            t.check(markVisible(iconA), `running mark visible for ${count} window(s)`);
            const shapes = gpuShapeCount(iconA);
            if (shapes !== null)
                t.equal(shapes, capped, `indicator shape count for ${count} window(s)`);
        }

        // Focus changes between app A and app B update the focused state and highlight.
        await t.until(() => iconA.focused && iconA.has_style_class_name('focused'),
            'app A focused');
        const focusedAlphaA = iconA.icon.get_theme_node().get_background_color().alpha;
        t.check(focusedAlphaA > 0, `focused app A highlight visible (alpha=${focusedAlphaA})`);

        const winB = await openReadyWindow(t, APP_B, 'Mark B 1', windowsB);
        Main.activateWindow(winB.window, global.display.get_current_time_roundtrip());
        await t.until(() => iconB.focused && !iconA.focused &&
            iconB.has_style_class_name('focused') && !iconA.has_style_class_name('focused'),
        'focus moves to app B');
        const unfocusedAlphaA = iconA.icon.get_theme_node().get_background_color().alpha;
        const focusedAlphaB = iconB.icon.get_theme_node().get_background_color().alpha;
        t.check(unfocusedAlphaA < focusedAlphaA, 'app A loses focused highlight');
        t.check(focusedAlphaB > 0, 'app B gains focused highlight');

        Main.activateWindow(windowsA[0].window, global.display.get_current_time_roundtrip());
        await t.until(() => iconA.focused && !iconB.focused, 'focus returns to app A');

        // Close app A's windows until the last one closes.
        while (windowsA.length > 0) {
            const client = windowsA.pop();
            // eslint-disable-next-line no-await-in-loop -- sequential close
            await client.close();
            const remaining = windowsA.length;
            if (remaining > 0) {
                const capped = Math.min(remaining, LIMIT);
                // eslint-disable-next-line no-await-in-loop -- verify step-down
                await t.until(() => iconA.windowsCount === remaining &&
                    iconA.has_style_class_name(`running${capped}`),
                `running mark after closing down to ${remaining}`);
                t.check(markVisible(iconA), `mark still visible with ${remaining} window(s)`);
            }
        }

        await t.until(() => !iconA.running && !iconA.focused && iconA.windowsCount === 0 &&
            activeRunningClasses(iconA).length === 0 && !markVisible(iconA),
        'running mark to clear with the last window');
        t.equal(iconA.has_style_class_name('running'), false, 'running class removed');
        t.equal(iconA.has_style_class_name('focused'), false, 'focused class removed');
    } finally {
        for (const list of [windowsA, windowsB]) {
            while (list.length) {
                const client = list.pop();
                // eslint-disable-next-line no-await-in-loop -- sequential cleanup
                await client.close().catch(() => {});
            }
        }
    }
}
