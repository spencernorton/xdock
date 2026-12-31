import {runCleanupTasks} from '../lifecycle.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

const released = [];
const errors = runCleanupTasks([
    ['box', () => released.push('box')],
    ['fault', () => {
        throw new Error('injected GJS failure');
    }],
    ['slider', () => released.push('slider')],
]);

assert(released.join(',') === 'box,slider', 'a failed cleanup kept the next one from running');
assert(errors.length === 1 && errors[0].name === 'fault', 'the failed cleanup is not reported');
print('GJS lifecycle fault injection: PASS');
