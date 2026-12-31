// Count work in each frame, including the allocations during a slide.
import St from 'gi://St';

async function sweep(t, side, ids) {
    await t.move(640, 400);
    t.settings.set_enum('dock-position', side);
    await t.until(() => t.dock?.position === side && t.dock.getDockState() === 2 &&
        ids.every(id => t.icon(id)?.mapped), 'the row of pinned apps');
    // Several settings changed at once, and the dock can still be built anew.
    let icons, since;
    await t.until(() => {
        const now = ids.map(t.icon);
        if (!now.every((icon, i) => icon?.mapped && icon === icons?.[i]))
            since = Date.now();
        icons = now;
        return Date.now() - since > 400;
    }, 'a row that stays');
    const {dash, _slider: slider} = t.dock;
    const points = icons.map(icon => t.middle(icon.icon._iconBin));
    const counts = icons.map(icon => {
        const count = [0, 0];
        for (const [i, name] of ['_syncFloat', '_syncFloatPosition'].entries()) {
            const method = icon[name].bind(icon);
            icon[name] = (...args) => {
                count[i]++;
                return method(...args);
            };
        }
        return count;
    });

    const dx = Number(side === St.Side.LEFT) - Number(side === St.Side.RIGHT);
    const dy = Number(side === St.Side.TOP) - Number(side === St.Side.BOTTOM);
    const peak = [0, 0];
    let samples = 0;
    let sliding = 0;
    let error = 0;
    // Clutter has decided by then what it repaints. A copy that moves later
    // shows with a cut edge.
    const pose = icon => {
        const {_floatClone: clone} = icon;
        return clone?.mapped ? [...clone.get_transformed_position(), clone.scale_x].join() : null;
    };
    let settled = [];
    let late = 0;
    const settledId = global.stage.connect('prepare-frame', () => {
        settled = icons.map(pose);
    });
    // Not every frame has something to paint.
    let followed = false;
    const countId = global.stage.connect('after-update', () => {
        for (const count of counts) {
            for (const j of [0, 1]) {
                // A layout before the first frame places the copies once more.
                if (followed)
                    peak[j] = Math.max(peak[j], count[j]);
                count[j] = 0;
            }
        }
        followed = Boolean(dash._stripFollowed);
    });
    const id = global.stage.connect('after-paint', () => {
        late += icons.filter((icon, i) => pose(icon) !== settled[i]).length;
        for (const icon of icons) {
            const scale = icon.get_parent()._magnifyScale;
            if (!icon._floatLayer?.visible && scale === 1)
                continue;
            const bin = icon.icon._iconBin;
            const clone = icon._floatClone;
            if (!clone?.mapped || !clone.has_allocation() || !bin.has_allocation() ||
                Math.abs(clone.scale_x - scale) > 1e-6 || Math.abs(clone.scale_y - scale) > 1e-6) {
                error = Infinity;
                continue;
            }
            // Transformed size can force layout and hide a missed frame.
            const [x, y] = bin.get_transformed_position();
            const [left, top] = clone.get_transformed_position();
            const cx = left + clone.width * clone.scale_x / 2;
            const cy = top + clone.height * clone.scale_y / 2;
            error = Math.max(error,
                Math.abs(cx - x - bin.width / 2 * (1 + dx * (scale - 1))),
                Math.abs(cy - y - bin.height / 2 * (1 + dy * (scale - 1))));
            samples++;
            if (slider.slideX > 0 && slider.slideX < 1)
                sliding++;
        }
    });
    try {
        for (const point of points)
            // eslint-disable-next-line no-await-in-loop -- sweep along the row
            await t.move(...point);
        await t.move(...points[6]);
        await t.wait(350);
        dash.holdMagnify('slide');
        await t.move(640, 400);
        slider.animateSlideTo(0, 350);
        await t.wait(450);
    } finally {
        global.stage.disconnect(id);
        global.stage.disconnect(settledId);
        global.stage.disconnect(countId);
        for (const icon of icons) {
            delete icon._syncFloat;
            delete icon._syncFloatPosition;
        }
        slider.animateSlideTo(1, 0);
        dash.releaseMagnify('slide');
    }
    console.log(`XDOCK-CHECK number: side ${side} peak sync/position ${peak.join('/')} over ${samples} copies, ${sliding} sliding, error ${error}`);
    t.check(samples > 20 && sliding > 0, 'copies painted during sweep and slide');
    t.check(peak[0] === 1 && peak[1] === 1, 'one sync and position per icon per frame');
    t.equal(late, 0, 'copies moved after Clutter chose what to repaint');
    t.check(error < 0.01, 'copy follows its slot and grows towards the screen interior');
}

export async function run(t) {
    global.force_animations = true;
    const ids = Array.from({length: 12}, (_, i) =>
        `xdock-popup-test-${String(i).padStart(2, '0')}.desktop`);
    global.settings.set_strv('favorite-apps', ids);
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_boolean('magnify-icons', true);
    t.settings.set_boolean('icon-size-fixed', false);
    t.settings.set_int('dash-max-icon-size', 32);
    for (const side of [St.Side.BOTTOM, St.Side.LEFT, St.Side.RIGHT, St.Side.TOP])
        // eslint-disable-next-line no-await-in-loop -- rebuild the dock between sweeps
        await sweep(t, side, ids);
}
