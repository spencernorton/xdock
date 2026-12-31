import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import {extractBlock} from './extractBlock.mjs';

// Exercise the shipped code with controlled GIO completions and a manual clock.
const source = readFileSync(new URL('../locations.js', import.meta.url), 'utf8');
const lookup = [
    extractBlock(source, /^[ \t]*prewarmHandlerApp\s*\(/m),
    extractBlock(source, /^[ \t]*_requestHandlerApp\s*\(/m),
    extractBlock(source, /^[ \t]*async launchWhenReady\s*\(/m),
].join('\n');
const log = extractBlock(source, /^function logLocationError\s*\(/m);
const launch = extractBlock(source, /^function launchLocation\s*\(/m);
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const warnings = [], notifications = [], opens = [], requests = [], timers = new Set();
    const codes = {CANCELLED: 1, NOT_MOUNTED: 2, TIMED_OUT: 3, NOT_FOUND: 4};
    class IOError extends Error {
        constructor(domain, code, message) {
            super(message);
            this.code = code;
        }
        matches(domain, code) { return this.code === code; }
    }
    class Cancellable {
        cancel() { this.cancelled = true; }
        is_cancelled() { return !!this.cancelled; }
    }
    const uri = 'file:///private/fixture-only';
    const file = {equal: other => other === file, get_uri: () => uri};
    const handler = {
        launch_uris([target], context) {
            opens.push({target, context});
            return true;
        },
    };
    const {Volume, start} = vm.runInNewContext(`
        String.prototype.format = function (name) { return this.replace('%s', name); };
        class MountableVolumeAppInfo { ${lookup} }
        ${log}
        ${launch}
        ({Volume: MountableVolumeAppInfo, start: launchLocation});
    `, {
        Utils: {CancellableChild: Cancellable},
        Gio: {IOErrorEnum: codes},
        GLib: {
            Error: IOError,
            timeout_add(priority, ms, callback) {
                timers.add(callback);
                return callback;
            },
            source_remove: id => timers.delete(id),
        },
        Shell: {AppState: {STARTING: 1, STOPPED: 0}},
        LAUNCH_HANDLER_MAX_WAIT: 200,
        console: {warn: (...args) => warnings.push(args)},
        global: {notify_error: (...args) => notifications.push(args)},
        getFileManagerApp: () => ({appInfo: handler}),
        _: value => value,
    });
    const info = Object.assign(new Volume(), {
        location: file, mount: {}, cancellable: new Cancellable(),
        _getHandlerAppAsync: (location, cancel) =>
            new Promise((resolve, reject) => requests.push({resolve, reject, cancel})),
        launch: () => assert.fail('the synchronous worker must not run on a cold launch'),
    });
    const app = {
        appInfo: info, state: 1, _dtdData: {}, get_name: () => 'Disk',
        _setState(state) { this.state = state; },
    };
    const fail = (code, message = uri) => requests[0].reject(new IOError(codes, code, message));
    const timeout = () => {
        const [callback] = timers;
        timers.delete(callback);
        callback();
    };
    return {app, info, requests, timers, handler, uri, start: () => start(app, 'workspace'),
        fail, codes, timeout, opens, warnings, notifications};
}

test('a timed-out lookup releases its request, ignores late success and permits retry', async () => {
    const f = fixture();
    const preparing = f.info.prewarmHandlerApp();
    assert.equal(f.start(), true);
    assert.equal(f.requests.length, 1);
    f.timeout();
    assert.equal(await preparing, null);
    f.requests[0].resolve(f.handler);
    await tick();
    assert.equal(f.requests[0].cancel.is_cancelled(), true);
    assert.equal(f.info._handlerAppRequest, null);
    assert.equal(f.info._handlerApp, undefined);
    assert.equal(f.app.state, 0);
    assert.equal(f.notifications.length, 1);
    assert.equal(f.opens.length, 0);
    f.start();
    f.requests[1].resolve(f.handler);
    await tick();
    assert.deepEqual(f.opens, [{target: f.uri, context: 'workspace'}]);
    assert.equal(f.timers.size, 0);
});

test('mounted location changes, cancellation and disposal cannot launch stale results', async () => {
    for (const change of [
        f => { f.info.location = {equal: () => false}; },
        f => { f.info.mount = null; },
        f => { f.info.mount = {}; },
        f => f.info.cancellable.cancel(),
        f => { f.app._dtdData = null; f.info.location = null; },
    ]) {
        const f = fixture();
        f.start();
        change(f);
        f.requests[0].resolve(f.handler);
        await tick();
        assert.deepEqual([f.opens, f.notifications, f.warnings], [[], [], []]);
        assert.equal(f.timers.size, 0);
        assert.equal(f.app.state, f.app._dtdData ? 0 : 1);
    }
});

test('a missing mount uses the file manager for this request only', async () => {
    const f = fixture();
    f.start();
    f.fail(f.codes.NOT_MOUNTED);
    await tick();
    assert.deepEqual(f.opens, [{target: f.uri, context: 'workspace'}]);
    assert.equal(f.info._handlerApp, undefined);
    assert.deepEqual(f.warnings, []);
});

test('a volume awaiting mount still takes its mount action immediately', () => {
    const f = fixture();
    f.info.mount = null;
    let mounts = 0;
    f.info.launch = () => ++mounts;
    assert.equal(f.start(), 1);
    assert.equal(mounts, 1);
    assert.equal(f.requests.length, 0);
});

test('location diagnostics exclude provider text, URIs and labels and ignore cancellation', async () => {
    const f = fixture();
    f.start();
    f.fail(42, `provider error opening ${f.uri} on Disk`);
    await tick();
    assert.deepEqual(f.warnings, [['XDock: Location launch failed (code 42)']]);
    assert.equal(f.notifications.length, 1);
    const cancelled = fixture();
    cancelled.start();
    cancelled.fail(cancelled.codes.CANCELLED);
    await tick();
    assert.deepEqual([cancelled.notifications, cancelled.warnings], [[], []]);
    assert.equal(cancelled.app.state, 0);
});
