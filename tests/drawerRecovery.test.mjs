import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import {isUserDrawer} from '../appLauncherModel.js';
import {extractBlock} from './extractBlock.mjs';

// Keep the real mutation and cleanup code. Only the settings backend and the
// Shell grid are stand-ins, so the synchronous failure paths are deterministic.
const source = readFileSync(new URL('../appDrawers.js', import.meta.url), 'utf8');
const store = extractBlock(source, /^export class DrawerStore\b/m).replace(/^export /, '');

function fixture({redraw = () => {}, writable = true, hidden = true} = {}) {
    const errors = [];
    const state = {children: ['a', 'b', 'c'], apps: ['last'], writes: 0, redraws: 0};
    const settings = {
        get_strv: () => [...state.children],
        set_strv(key, value) {
            assert.equal(key, 'folder-children');
            if (!writable || state.locked)
                return false;
            state.writes++;
            state.children = [...value];
            return true;
        },
    };
    const folder = {
        get_boolean: () => false,
        get_string: () => 'B',
        get_strv: key => key === 'apps' ? [...state.apps] : [],
        set_strv(key, value) {
            assert.equal(key, 'apps');
            state.apps = [...value];
            return true;
        },
    };
    const grid = {
        _redisplay() {
            state.redraws++;
            assert.deepEqual(state.children, ['a', 'c']);
            redraw(state);
        },
    };
    const Store = vm.runInNewContext(`(${store})`, {
        gridAppDisplay: () => grid,
        gridFolderIcon: () => ({visible: !hidden}),
        isUserDrawer,
        logError: e => errors.push(e),
    });
    const drawers = Object.create(Store.prototype);
    drawers._settings = settings;
    drawers._folderSettings = () => folder;
    return {drawers, state, errors, grid};
}

test('the last app leaves an empty drawer in its original position', () => {
    const {drawers, state} = fixture();
    assert.equal(drawers.removeApp('b', 'last'), true);
    assert.deepEqual(state.apps, []);
    assert.equal(state.redraws, 1);
    assert.deepEqual(state.children, ['a', 'b', 'c']);
});

test('a failed grid rebuild restores the drawer without undoing other changes', () => {
    const {drawers, state} = fixture({
        redraw(s) {
            s.children = ['new', 'c'];
            throw new Error('redraw failed');
        },
    });
    assert.throws(() => drawers.removeApp('b', 'last'), /redraw failed/);
    assert.deepEqual(state.children, ['new', 'b', 'c']);
});

test('a refused restore reports the write failure and preserves the redraw exception', () => {
    const {drawers, errors} = fixture({
        redraw(s) {
            s.locked = true;
            throw new Error('redraw failed');
        },
    });
    assert.throws(() => drawers.removeApp('b', 'last'), /redraw failed/);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /restore the drawer/);
});

test('a drawer restored during redisplay is neither moved nor duplicated', () => {
    const {drawers, state} = fixture({redraw: s => s.children.unshift('b')});
    drawers.removeApp('b', 'last');
    assert.deepEqual(state.children, ['b', 'a', 'c']);
    assert.equal(state.writes, 1);
});

test('unavailable grid, visible icon or locked folder list avoids the temporary rewrite', () => {
    for (const options of [{writable: false}, {hidden: false}, {missing: true}]) {
        const {drawers, state, grid} = fixture(options);
        if (options.missing)
            delete grid._redisplay;
        drawers.removeApp('b', 'last');
        assert.deepEqual(state.children, ['a', 'b', 'c']);
        assert.equal(state.writes, 0);
        assert.equal(state.redraws, 0);
    }
});

test('a stale menu cannot change a deleted folder', () => {
    const {drawers, state} = fixture();
    state.children = ['a', 'c'];
    assert.equal(drawers.removeApp('b', 'last'), false);
    assert.deepEqual(state.apps, ['last']);
});
