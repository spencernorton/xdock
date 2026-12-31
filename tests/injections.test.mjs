import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {URL} from 'node:url';

import {extractBlock} from './extractBlock.mjs';

const utils = await readFile(new URL('../utils.js', import.meta.url), 'utf8');
const lifecycleUrl = new URL('../lifecycle.js', import.meta.url).href;
const basic = extractBlock(utils, /^const BasicHandler =/m);
const injections = extractBlock(utils, /^export class InjectionsHandler\b/m);
const {BasicHandler, InjectionsHandler} = await import(`data:text/javascript,${encodeURIComponent(
    `import {runCleanupTasks} from '${lifecycleUrl}';\n` +
    `const logError = () => {};\n` +
    `export ${basic};\n${injections}`)}`);

const handler = new InjectionsHandler();
const greet = original => `dock ${original()}`;

test('an own function and an inherited one both return to what they were', () => {
    class Base {
        name() {
            return 'stock';
        }
    }
    const stock = Base.prototype.name;
    const own = handler._create(Base.prototype, 'name', greet);
    const instance = new Base();
    const inherited = handler._create(instance, 'name', greet);
    assert.equal(instance.name(), 'dock dock stock');

    handler._remove(inherited);
    assert.equal(Object.hasOwn(instance, 'name'), false);
    handler._remove(own);
    assert.equal(Base.prototype.name, stock);
});

test('a patch that another extension made later survives, and ours stops acting', () => {
    const shell = {name: () => 'stock'};
    const item = handler._create(shell, 'name', greet);
    const ours = shell.name;
    const theirs = () => `other ${ours()}`;
    shell.name = theirs;
    assert.equal(shell.name(), 'other dock stock');

    handler._remove(item);
    assert.equal(shell.name, theirs);
    assert.equal(shell.name(), 'other stock');
});

test('handler cleanup retains failed items and re-entrant additions for a later retry', () => {
    const label = Symbol('retry');
    let failSecond = true;
    const removed = [];

    class RecordingHandler extends BasicHandler {
        _create(name) {
            return name;
        }

        _remove(item) {
            if (item === 'second' && failSecond) {
                // Re-entrantly add a handler under the same label during teardown.
                this.addWithLabel(label, 'added-during-removal', null, null);
                throw new Error('disconnect raced');
            }
            removed.push(item);
        }
    }

    const owned = new RecordingHandler();
    owned.addWithLabel(label,
        ['first', null, null],
        ['second', null, null],
        ['third', null, null]);

    assert.throws(() => owned.removeWithLabel(label), /disconnect raced/);
    assert.deepEqual(removed, ['third', 'first']);
    assert.deepEqual(owned._storage[label], ['second', 'added-during-removal']);

    failSecond = false;
    assert.deepEqual(owned.removeWithLabel(label), []);
    assert.deepEqual(removed, ['third', 'first', 'added-during-removal', 'second']);
    assert.equal(owned._storage[label], undefined);
});
