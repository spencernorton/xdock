import test from 'node:test';
import assert from 'node:assert/strict';

import {
    HideMode,
    applyHideMode,
    applyMonitorSelection,
    buildMonitorEntries,
    hideModeToSettings,
    readHideMode,
    resolveMonitorSelection,
} from '../prefs-mappings.js';

function makeFakeSettings(initial = {}) {
    const values = new Map(Object.entries(initial));
    const log = [];
    let delayed = false;
    let staged = null;

    const write = (key, value) => {
        log.push({op: 'set', key, value, delayed});
        if (delayed)
            staged.set(key, value);
        else
            values.set(key, value);
    };

    const api = {
        values,
        log,
        get_int: key => values.get(key),
        get_string: key => values.get(key),
        get_boolean: key => values.get(key),
        set_int: (key, value) => write(key, value),
        set_string: (key, value) => write(key, value),
        set_boolean: (key, value) => write(key, value),
        delay() {
            delayed = true;
            staged = new Map();
            log.push({op: 'delay'});
        },
        apply() {
            assert.equal(delayed, true, 'apply() requires delay() first');
            for (const [key, value] of staged)
                values.set(key, value);
            log.push({op: 'apply', keys: [...staged.keys()]});
            staged = new Map();
        },
    };
    return api;
}

const SAMPLE_MONITORS = [
    {index: 0, active: true, isPrimary: true, connector: 'eDP-1', displayName: 'Built-in'},
    {index: 1, active: true, isPrimary: false, connector: 'HDMI-1', displayName: 'External'},
    {index: 2, active: false, isPrimary: false, connector: 'DP-2', displayName: 'Disconnected'},
];

test('Show On list starts with Primary Display followed by connected displays only', () => {
    const entries = buildMonitorEntries(SAMPLE_MONITORS);
    assert.equal(entries.length, 3);
    assert.equal(entries[0].isPrimaryEntry, true);
    assert.equal(entries[0].connector, null);
    assert.equal(entries[1].connector, 'eDP-1');
    assert.equal(entries[2].connector, 'HDMI-1');
});

test('Show On reads preferred-monitor and connector per agreement', () => {
    const entries = buildMonitorEntries(SAMPLE_MONITORS);

    // preferred-monitor=0 is always Primary Display even with a saved connector.
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: 0,
        preferredMonitorByConnector: 'HDMI-1',
    }), 0);

    // preferred-monitor=-2 with "primary" or an absent connector reads as Primary Display.
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: -2,
        preferredMonitorByConnector: 'primary',
    }), 0);
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: -2,
        preferredMonitorByConnector: 'DP-2',
    }), 0);
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: -2,
        preferredMonitorByConnector: 'VGA-9',
    }), 0);

    // Connected connectors resolve to their specific entry (even if primary).
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: -2,
        preferredMonitorByConnector: 'eDP-1',
    }), 1);
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: -2,
        preferredMonitorByConnector: 'HDMI-1',
    }), 2);

    // Legacy index values still resolve cleanly.
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: -1,
        preferredMonitorByConnector: 'HDMI-1',
    }), 0);
    assert.equal(resolveMonitorSelection(entries, {
        preferredMonitor: 1,
        preferredMonitorByConnector: 'primary',
    }), 2);
});

test('Show On writes preferred-monitor=0 for Primary Display without writing a connector', () => {
    const entries = buildMonitorEntries(SAMPLE_MONITORS);
    const settings = makeFakeSettings({
        'preferred-monitor': -2,
        'preferred-monitor-by-connector': 'HDMI-1',
    });

    assert.equal(applyMonitorSelection(entries, 0, settings), true);
    assert.equal(settings.get_int('preferred-monitor'), 0);
    assert.equal(settings.get_string('preferred-monitor-by-connector'), 'HDMI-1');
    assert.deepEqual(settings.log, [
        {op: 'set', key: 'preferred-monitor', value: 0, delayed: false},
    ]);
});

test('Show On writes connector and preferred-monitor=-2 only when picking a display', () => {
    const entries = buildMonitorEntries(SAMPLE_MONITORS);
    const settings = makeFakeSettings({
        'preferred-monitor': 0,
        'preferred-monitor-by-connector': 'primary',
    });
    const batch = makeFakeSettings();

    assert.equal(applyMonitorSelection(entries, 2, settings, () => batch), true);
    assert.equal(settings.log.length, 0);
    assert.equal(batch.get_string('preferred-monitor-by-connector'), 'HDMI-1');
    assert.equal(batch.get_int('preferred-monitor'), -2);
    assert.equal(batch.log[0].op, 'delay');
    assert.equal(batch.log[batch.log.length - 1].op, 'apply');
    assert.deepEqual(batch.log[batch.log.length - 1].keys, [
        'preferred-monitor-by-connector',
        'preferred-monitor',
    ]);
});

test('Show On ignores out-of-range selections', () => {
    const entries = buildMonitorEntries(SAMPLE_MONITORS);
    const settings = makeFakeSettings();
    assert.equal(applyMonitorSelection(entries, -1, settings), false);
    assert.equal(applyMonitorSelection(entries, 99, settings), false);
    assert.equal(settings.log.length, 0);
});

test('Hide Automatically reads all eight key combinations in canonical priority order', () => {
    // dock-fixed=true is always Never.
    for (const autohide of [false, true]) {
        for (const intellihide of [false, true]) {
            assert.equal(readHideMode({dockFixed: true, autohide, intellihide}),
                HideMode.NEVER);
        }
    }

    // dock-fixed=false, intellihide=true is Overlaps regardless of autohide.
    assert.equal(readHideMode({dockFixed: false, autohide: true, intellihide: true}),
        HideMode.OVERLAP);
    assert.equal(readHideMode({dockFixed: false, autohide: false, intellihide: true}),
        HideMode.OVERLAP);

    // dock-fixed=false, intellihide=false, autohide=true is Always.
    assert.equal(readHideMode({dockFixed: false, autohide: true, intellihide: false}),
        HideMode.ALWAYS);

    // All three false reads as Never.
    assert.equal(readHideMode({dockFixed: false, autohide: false, intellihide: false}),
        HideMode.NEVER);
});

test('Hide Automatically writes all three keys atomically with delay and apply', () => {
    const expected = [
        [HideMode.NEVER, {dockFixed: true, autohide: true, intellihide: true}],
        [HideMode.OVERLAP, {dockFixed: false, autohide: true, intellihide: true}],
        [HideMode.ALWAYS, {dockFixed: false, autohide: true, intellihide: false}],
    ];

    for (const [mode, tuple] of expected) {
        assert.deepEqual(hideModeToSettings(mode), tuple);
        const batch = makeFakeSettings();
        assert.equal(applyHideMode(mode, () => batch), true);
        assert.equal(batch.get_boolean('dock-fixed'), tuple.dockFixed);
        assert.equal(batch.get_boolean('autohide'), tuple.autohide);
        assert.equal(batch.get_boolean('intellihide'), tuple.intellihide);
        assert.equal(batch.log[0].op, 'delay');
        assert.equal(batch.log[batch.log.length - 1].op, 'apply');
        assert.deepEqual(batch.log[batch.log.length - 1].keys, [
            'dock-fixed',
            'autohide',
            'intellihide',
        ]);
        assert.equal(readHideMode(tuple), mode);
    }

    const noopBatch = makeFakeSettings();
    assert.equal(applyHideMode(-1, () => noopBatch), false);
    assert.equal(noopBatch.log.length, 0);
});
