import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {URL} from 'node:url';

const utils = await readFile(new URL('../utils.js', import.meta.url), 'utf8');
const start = utils.indexOf('export class InjectionsHandler');
const end = utils.indexOf('\n}\n', start) + 3;
const {InjectionsHandler} = await import(`data:text/javascript,${encodeURIComponent(
    `class BasicHandler {}\n${utils.slice(start, end)}`)}`);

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
