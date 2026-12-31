import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ALL_DISPLAYS,
    HIDE_MODE_SETTINGS,
    HideMode,
    PRIMARY_DISPLAY,
    readHideMode,
    readShowOn,
    showOnSettings,
} from '../prefs-mappings.js';

const CONNECTORS = ['eDP-1', 'HDMI-1'];

test('Show On reads its three keys per agreement', () => {
    // preferred-monitor=0 is always Primary Display even with a saved connector.
    assert.equal(readShowOn(CONNECTORS, false, 0, 'HDMI-1'), PRIMARY_DISPLAY);

    // preferred-monitor=-2 with "primary" or an absent connector reads as Primary Display.
    for (const connector of ['primary', 'VGA-9', ''])
        assert.equal(readShowOn(CONNECTORS, false, -2, connector), PRIMARY_DISPLAY);

    // Connected connectors resolve to their specific entry (even if primary).
    assert.equal(readShowOn(CONNECTORS, false, -2, 'eDP-1'), 2);
    assert.equal(readShowOn(CONNECTORS, false, -2, 'HDMI-1'), 3);

    assert.equal(readShowOn(CONNECTORS, true, -2, 'HDMI-1'), ALL_DISPLAYS);

    // Legacy values: -1 is the primary display, a number gets an entry of its own.
    assert.equal(readShowOn(CONNECTORS, false, -1, 'HDMI-1'), PRIMARY_DISPLAY);
    assert.equal(readShowOn(CONNECTORS, false, 1, 'primary'), 4);
    assert.equal(showOnSettings(CONNECTORS, 4), null);
});

test('Show On writes a connector only when picking a display', () => {
    assert.deepEqual(showOnSettings(CONNECTORS, PRIMARY_DISPLAY),
        {'multi-monitor': false, 'preferred-monitor': 0});
    assert.deepEqual(showOnSettings(CONNECTORS, ALL_DISPLAYS), {'multi-monitor': true});
    assert.deepEqual(showOnSettings(CONNECTORS, 3), {
        'multi-monitor': false,
        'preferred-monitor': -2,
        'preferred-monitor-by-connector': 'HDMI-1',
    });
});

test('Show On ignores out-of-range selections', () => {
    assert.equal(showOnSettings(CONNECTORS, -1), null);
    assert.equal(showOnSettings(CONNECTORS, 99), null);
});

test('Hide Automatically reads all eight key combinations in canonical priority order', () => {
    // dock-fixed=true is always Never.
    for (const autohide of [false, true]) {
        for (const intellihide of [false, true])
            assert.equal(readHideMode(true, autohide, intellihide), HideMode.NEVER);
    }

    // dock-fixed=false, intellihide=true is Overlaps regardless of autohide.
    assert.equal(readHideMode(false, true, true), HideMode.OVERLAP);
    assert.equal(readHideMode(false, false, true), HideMode.OVERLAP);

    // dock-fixed=false, intellihide=false, autohide=true is Always.
    assert.equal(readHideMode(false, true, false), HideMode.ALWAYS);

    // All three false reads as Never.
    assert.equal(readHideMode(false, false, false), HideMode.NEVER);
});

test('Hide Automatically writes all three keys for every mode', () => {
    assert.deepEqual(HIDE_MODE_SETTINGS, [
        {'dock-fixed': true, 'autohide': true, 'intellihide': true},
        {'dock-fixed': false, 'autohide': true, 'intellihide': true},
        {'dock-fixed': false, 'autohide': true, 'intellihide': false},
    ]);
    HIDE_MODE_SETTINGS.forEach((values, mode) => assert.equal(readHideMode(
        values['dock-fixed'], values['autohide'], values['intellihide']), mode));
});
