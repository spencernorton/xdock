// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

// The choices of the options window that span several settings, as plain data:
// prefs.js applies them, Node tests them.

export const HideMode = Object.freeze({
    NEVER: 0,
    OVERLAP: 1,
    ALWAYS: 2,
});

export const HIDE_MODE_SETTINGS = Object.freeze([
    {'dock-fixed': true, 'autohide': true, 'intellihide': true},
    {'dock-fixed': false, 'autohide': true, 'intellihide': true},
    {'dock-fixed': false, 'autohide': true, 'intellihide': false},
]);

/**
 * @param {boolean} dockFixed value of dock-fixed
 * @param {boolean} autohide value of autohide
 * @param {boolean} intellihide value of intellihide
 * @returns {number} one of HideMode
 */
export function readHideMode(dockFixed, autohide, intellihide) {
    if (dockFixed)
        return HideMode.NEVER;
    if (intellihide)
        return HideMode.OVERLAP;
    return autohide ? HideMode.ALWAYS : HideMode.NEVER;
}

// The Show On list: these two, then the connected displays.
export const PRIMARY_DISPLAY = 0;
export const ALL_DISPLAYS = 1;
const FIRST_DISPLAY = 2;

/**
 * @param {string[]} connectors of the displays in the list
 * @param {boolean} multiMonitor value of multi-monitor
 * @param {number} preferredMonitor value of preferred-monitor
 * @param {string} connector value of preferred-monitor-by-connector
 * @returns {number} index in the list; one past its end for a display that an
 *     old setting names by its number
 */
export function readShowOn(connectors, multiMonitor, preferredMonitor, connector) {
    if (multiMonitor)
        return ALL_DISPLAYS;
    if (preferredMonitor > 0)
        return FIRST_DISPLAY + connectors.length;
    const display = preferredMonitor === -2 ? connectors.indexOf(connector) : -1;
    return display < 0 ? PRIMARY_DISPLAY : FIRST_DISPLAY + display;
}

/**
 * @param {string[]} connectors of the displays in the list
 * @param {number} selected index in the list
 * @returns {object | null} the settings to write; a connector only for a display
 *     the user picked
 */
export function showOnSettings(connectors, selected) {
    if (selected === PRIMARY_DISPLAY)
        return {'multi-monitor': false, 'preferred-monitor': 0};
    if (selected === ALL_DISPLAYS)
        return {'multi-monitor': true};
    const connector = connectors[selected - FIRST_DISPLAY];
    return connector ? {
        'multi-monitor': false,
        'preferred-monitor': -2,
        'preferred-monitor-by-connector': connector,
    } : null;
}
