// timeout: 60
// All four sides of the screen: placement, size, hiding and showing, plus
// high-contrast opaque dock background.
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const [HIDDEN, SHOWN] = [0, 2];

export async function run(t) {
    global.force_animations = true;
    const a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
    const prevHighContrast = a11y.get_boolean('high-contrast');

    try {
        const monitor = Main.layoutManager.primaryMonitor;
        const centerX = monitor.x + Math.round(monitor.width / 2);
        const centerY = monitor.y + Math.round(monitor.height / 2);
        const panelHeight = Main.panel.height;

        const sides = [
            {
                side: St.Side.TOP,
                name: 'TOP',
                horizontal: true,
                edge: [centerX, monitor.y],
                checkPlacement: (x, y, w, h) => y <= panelHeight + 8 && w > h,
            },
            {
                side: St.Side.RIGHT,
                name: 'RIGHT',
                horizontal: false,
                edge: [monitor.x + monitor.width - 1, centerY],
                checkPlacement: (x, y, w, h) => x + w >= monitor.x + monitor.width - 8 && h > w,
            },
            {
                side: St.Side.BOTTOM,
                name: 'BOTTOM',
                horizontal: true,
                edge: [centerX, monitor.y + monitor.height - 1],
                checkPlacement: (x, y, w, h) => y + h >= monitor.y + monitor.height - 8 && w > h,
            },
            {
                side: St.Side.LEFT,
                name: 'LEFT',
                horizontal: false,
                edge: [monitor.x, centerY],
                checkPlacement: (x, y, w, h) => x <= monitor.x + 8 && h > w,
            },
        ];

        const measureBox = () => {
            const [x, y] = t.dock._box.get_transformed_position();
            const [w, h] = t.dock._box.get_transformed_size();
            return [x, y, w, h];
        };

        /* eslint-disable no-await-in-loop -- test each screen side in order */
        for (const spec of sides) {
            await t.move(centerX, centerY);
            t.settings.set_enum('dock-position', spec.side);
            t.settings.set_boolean('dock-fixed', true);
            t.settings.set_int('dash-max-icon-size', 32);
            await t.until(() => t.dock?.position === spec.side &&
                t.dock.getDockState() === SHOWN &&
                t.dock._box.get_transformed_size()[0] > 20 &&
                t.dock._box.get_transformed_size()[1] > 20,
            `${spec.name} fixed dock shown`);

            const [x, y, smallW, smallH] = measureBox();
            t.check(spec.checkPlacement(x, y, smallW, smallH),
                `${spec.name}: unexpected box [${Math.round(x)}, ${Math.round(y)}, ${Math.round(smallW)}, ${Math.round(smallH)}]`);

            // Size grows when dash-max-icon-size increases.
            const smallThickness = spec.horizontal ? smallH : smallW;
            t.settings.set_int('dash-max-icon-size', 64);
            await t.until(() => {
                const [, , w, h] = measureBox();
                return (spec.horizontal ? h : w) > smallThickness + 16;
            }, `${spec.name} dock to grow with icon size`);

            // Hiding and showing via pointer at the screen edge.
            t.settings.set_boolean('dock-fixed', false);
            t.settings.set_boolean('intellihide', false);
            t.settings.set_boolean('autohide', true);
            t.settings.set_boolean('require-pressure-to-show', false);
            await t.move(centerX, centerY);
            await t.until(() => t.dock.getDockState() === HIDDEN, `${spec.name} dock to hide`);

            await t.move(...spec.edge);
            await t.until(() => t.dock.getDockState() === SHOWN, `${spec.name} dock to show at edge`);

            await t.move(centerX, centerY);
            await t.until(() => t.dock.getDockState() === HIDDEN, `${spec.name} dock to hide again`);
        }
        /* eslint-enable no-await-in-loop */

        // High-contrast mode forces an opaque dock background.
        t.settings.set_enum('dock-position', St.Side.BOTTOM);
        t.settings.set_boolean('dock-fixed', true);
        t.settings.set_int('dash-max-icon-size', 48);
        await t.until(() => t.dock?.position === St.Side.BOTTOM &&
            t.dock.getDockState() === SHOWN, 'bottom fixed dock for high-contrast check');

        a11y.set_boolean('high-contrast', true);
        await t.until(() => t.dock.dash._background.get_theme_node()
            .get_background_color().alpha === 255,
        'high-contrast mode to make dock background opaque');
        a11y.set_boolean('high-contrast', false);
    } finally {
        a11y.set_boolean('high-contrast', prevHighContrast);
    }
}
