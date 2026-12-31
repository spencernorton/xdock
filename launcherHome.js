// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

// Resolve both sources through the same visibility and parental-control filter.
// Remove every favorite before truncating Pinned, even ones below the fold.
export function homeApps(catalog, favorites, running, usage) {
    const available = new Map(catalog.map(entry => [entry.id, entry]));
    function take(apps) {
        const entries = [];
        for (const app of apps) {
            const id = app.get_id();
            if (available.has(id)) {
                entries.push(available.get(id));
                available.delete(id);
            }
        }
        return entries;
    }

    const pinned = take(favorites);
    const active = running.map(app => ({
        app,
        time: Math.max(0, ...app.get_windows().map(window => window.get_user_time())),
    })).sort((a, b) => b.time - a.time);
    const recent = take(active.map(item => item.app).concat(usage));
    return {pinned, recent};
}

export function fitHome({pinned, recent}, columns, height, iconSize, scale) {
    const sections = Number(!!pinned.length) + Number(!!recent.length);
    const heading = Math.min(Math.round(30 * scale), Math.floor(height / 7));
    const available = height - sections * heading;
    const caption = Math.ceil(36 * scale);
    const natural = iconSize + caption + 12;
    const rows = Math.max(sections, Math.floor(available / natural), 1);
    const tile = Math.min(natural, Math.floor(available / rows));
    const pinnedRows = Math.min(rows - Number(!!recent.length), Math.ceil(pinned.length / columns));
    const labelHeight = Math.min(caption, Math.floor(tile * 0.54));
    const top = pinned.slice(0, pinnedRows * columns);
    const bottom = recent.slice(0, (rows - pinnedRows) * columns);
    return {
        items: top.concat(bottom),
        pinned: top.length,
        recent: bottom.length,
        heading,
        tile,
        caption: labelHeight,
        iconSize: Math.min(iconSize, Math.max(16, tile - labelHeight - 12)),
    };
}
