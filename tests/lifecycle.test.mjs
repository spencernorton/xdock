import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DeferredTask,
    runCleanupTasks,
} from '../lifecycle.js';

test('cleanup continues in order after a task fails', () => {
    const calls = [];
    const reported = [];
    const failure = new Error('first cleanup failed');

    const errors = runCleanupTasks([
        ['first', () => calls.push('first')],
        ['failure', () => {
            calls.push('failure');
            throw failure;
        }],
        ['last', () => calls.push('last')],
    ], (error, name) => reported.push({error, name}));

    assert.deepEqual(calls, ['first', 'failure', 'last']);
    assert.deepEqual(errors, [{name: 'failure', error: failure}]);
    assert.deepEqual(reported, [{name: 'failure', error: failure}]);
});

test('a failing error reporter cannot interrupt cleanup', () => {
    const calls = [];

    const errors = runCleanupTasks([
        ['failure', () => {
            throw new Error('cleanup failed');
        }],
        ['last', () => calls.push('last')],
    ], () => {
        throw new Error('reporter failed');
    });

    assert.equal(errors.length, 1);
    assert.deepEqual(calls, ['last']);
});

test('successful cleanup returns no errors', () => {
    assert.deepEqual(runCleanupTasks([
        ['first', () => {}],
        ['second', () => {}],
    ]), []);
});

test('nested cleanup failures remain observable to the owner', () => {
    const nestedFailure = new Error('nested handler failed');
    const calls = [];

    const errors = runCleanupTasks([
        ['handler group', () => [{name: 'signal #2', error: nestedFailure}]],
        ['last', () => calls.push('last')],
    ]);

    assert.deepEqual(errors, [{
        name: 'handler group: signal #2',
        error: nestedFailure,
    }]);
    assert.deepEqual(calls, ['last']);
});

test('deferred teardown suppresses callbacks and retries failed cancellation', () => {
    let scheduledCallback;
    let cancellationAttempts = 0;
    let callbackCalls = 0;
    const task = new DeferredTask(callback => {
        scheduledCallback = callback;
        return 42;
    }, id => {
        assert.equal(id, 42);
        cancellationAttempts++;
        if (cancellationAttempts === 1)
            throw new Error('cancel raced');
    });

    assert.equal(task.schedule(() => callbackCalls++), true);
    assert.throws(() => task.deactivate(), /cancel raced/);
    assert.equal(task.pending, true);
    assert.equal(task.schedule(() => callbackCalls++), false);
    assert.equal(task.cancel(), true);
    assert.equal(task.pending, false);

    // A callback already dispatched by the scheduler may still race the
    // successful cancellation; deactivation makes that callback inert.
    scheduledCallback();
    assert.equal(callbackCalls, 0);
    assert.equal(cancellationAttempts, 2);
});

test('deferred callback can schedule its successor without stale pending state', () => {
    const scheduledCallbacks = [];
    const task = new DeferredTask(callback => {
        scheduledCallbacks.push(callback);
        return scheduledCallbacks.length;
    }, () => {});
    let calls = 0;

    task.schedule(() => {
        calls++;
        assert.equal(task.pending, false);
        assert.equal(task.schedule(() => calls++), true);
    });
    scheduledCallbacks[0]();

    assert.equal(task.pending, true);
    scheduledCallbacks[1]();
    assert.equal(task.pending, false);
    assert.equal(calls, 2);
});
