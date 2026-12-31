// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

// Pure settings mappings shared by prefs.js and Node tests (no GNOME imports).

export const HideMode = Object.freeze({
    NEVER: 0,
    OVERLAP: 1,
    ALWAYS: 2,
});

/**
 * Build the Show On combo entries: "Primary Display" first, followed by one
 * entry for each currently connected (active) display.
 *
 * @param {Array<{active: boolean, connector: string, index: number}>} monitors
 * @returns {Array<{isPrimaryEntry: boolean, connector: string|null, monitor: object|null}>}
 */
export function buildMonitorEntries(monitors) {
    const entries = [{isPrimaryEntry: true, connector: null, monitor: null}];
    for (const monitor of monitors) {
        if (!monitor.active)
            continue;
        entries.push({
            isPrimaryEntry: false,
            connector: monitor.connector,
            monitor,
        });
    }
    return entries;
}

/**
 * Resolve which index in `entries` represents the current Show On settings.
 *
 * @param {Array<{isPrimaryEntry: boolean, connector: string|null, monitor: object|null}>} entries
 * @param {{preferredMonitor: number, preferredMonitorByConnector: string}} state
 * @returns {number} selected index in `entries`
 */
export function resolveMonitorSelection(entries, {preferredMonitor, preferredMonitorByConnector}) {
    if (preferredMonitor === 0 || preferredMonitor === -1)
        return 0;

    if (preferredMonitor === -2) {
        if (!preferredMonitorByConnector || preferredMonitorByConnector === 'primary')
            return 0;
        const match = entries.findIndex(entry =>
            !entry.isPrimaryEntry && entry.connector === preferredMonitorByConnector);
        return match >= 0 ? match : 0;
    }

    const legacyMatch = entries.findIndex(entry =>
        !entry.isPrimaryEntry && entry.monitor?.index === preferredMonitor);
    return legacyMatch >= 0 ? legacyMatch : 0;
}

/**
 * Apply a user-selected Show On entry to GSettings. Choosing "Primary Display"
 * writes only `preferred-monitor=0` (never a connector); choosing a connected
 * display writes `preferred-monitor=-2` and its connector.
 *
 * @param {Array<{isPrimaryEntry: boolean, connector: string|null}>} entries
 * @param {number} selectedIndex
 * @param {object} settings GSettings-compatible object
 * @param {Function} [createBatchSettings] factory for an atomic delay/apply GSettings instance
 * @returns {boolean} true when a valid entry was applied
 */
export function applyMonitorSelection(entries, selectedIndex, settings, createBatchSettings = null) {
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= entries.length)
        return false;

    const entry = entries[selectedIndex];
    if (entry.isPrimaryEntry) {
        settings.set_int('preferred-monitor', 0);
        return true;
    }

    if (!entry.connector)
        return false;

    if (createBatchSettings) {
        const batch = createBatchSettings();
        batch.delay();
        batch.set_string('preferred-monitor-by-connector', entry.connector);
        batch.set_int('preferred-monitor', -2);
        batch.apply();
    } else {
        settings.set_string('preferred-monitor-by-connector', entry.connector);
        settings.set_int('preferred-monitor', -2);
    }
    return true;
}

/**
 * Read the Hide Automatically choice from the three boolean keys in canonical
 * order: dock-fixed -> Never; else intellihide -> Overlaps; else autohide ->
 * Always; else (all false) -> Never.
 *
 * @param {{dockFixed: boolean, autohide: boolean, intellihide: boolean}} state
 * @returns {number} one of HideMode
 */
export function readHideMode({dockFixed, autohide, intellihide}) {
    if (dockFixed)
        return HideMode.NEVER;
    if (intellihide)
        return HideMode.OVERLAP;
    if (autohide)
        return HideMode.ALWAYS;
    return HideMode.NEVER;
}

/**
 * Map a Hide Automatically choice to the three boolean keys written together.
 *
 * @param {number} mode one of HideMode
 * @returns {{dockFixed: boolean, autohide: boolean, intellihide: boolean}|null}
 */
export function hideModeToSettings(mode) {
    switch (mode) {
    case HideMode.NEVER:
        return {dockFixed: true, autohide: true, intellihide: true};
    case HideMode.OVERLAP:
        return {dockFixed: false, autohide: true, intellihide: true};
    case HideMode.ALWAYS:
        return {dockFixed: false, autohide: true, intellihide: false};
    default:
        return null;
    }
}

/**
 * Write all three Hide Automatically keys atomically with delay() and apply().
 *
 * @param {number} mode one of HideMode
 * @param {Function} createBatchSettings factory returning a fresh GSettings instance
 * @returns {boolean} true when applied
 */
export function applyHideMode(mode, createBatchSettings) {
    const values = hideModeToSettings(mode);
    if (!values)
        return false;

    const batch = createBatchSettings();
    batch.delay();
    batch.set_boolean('dock-fixed', values.dockFixed);
    batch.set_boolean('autohide', values.autohide);
    batch.set_boolean('intellihide', values.intellihide);
    batch.apply();
    return true;
}
