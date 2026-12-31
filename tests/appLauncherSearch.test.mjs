import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';

import {filterCatalog} from '../appLauncherModel.js';
import {indexApp, rankResults} from '../launcherSearch.js';
import {queries} from './shell/checks/launcher-search.data/queries.js';

function entry(name, fields = {}) {
    return {id: name, name, search: indexApp({name, ...fields})};
}

// Use the same desktop entries as the Shell check, with no native search
// results, so a strong system match can't hide a broken fallback.
const directory = new URL('./shell/checks/launcher-search.data/applications/', import.meta.url);
const catalog = await Promise.all((await readdir(directory)).map(async file => {
    const text = await readFile(new URL(file, directory), 'utf8');
    const fields = Object.fromEntries(text.trim().split('\n').slice(1).map(line => line.split('=')));
    return entry(fields.Name, {
        genericName: fields.GenericName,
        keywords: fields.Keywords.split(';'),
        description: fields.Comment,
        executable: fields.Exec.split(' ')[0],
    });
}));

function names(query, apps = catalog, options = {}) {
    return filterCatalog(apps, query, Infinity, options).items.map(app => app.name);
}

assert.equal(Object.keys(queries).length, 30);
for (const [query, expected] of Object.entries(queries))
    assert.match(names(query)[0], expected, query);

assert.equal(names('display')[0], 'Settings');
assert.equal(names('browser web')[0], 'Brave');
assert.equal(names('editor text')[0], 'Text Editor');
assert.ok(names('te').includes('Text Editor'));
assert.equal(names('am')[0], 'Apple Music');
assert.equal(names('cafe', [entry('Café')])[0], 'Café');
assert.equal(names('shelltool', [entry('Utilities', {executable: '/bin/shelltool'})])[0], 'Utilities');
for (const query of ['chrme', 'chroome', 'chorme', 'chrame'])
    assert.equal(names(query)[0], 'Chrome', query);
assert.deepEqual(names('x', [entry('A')]), []);
assert.deepEqual(names('ax', [entry('Ab')]), []);
assert.deepEqual(names('axx', [entry('Abc')]), []);
assert.deepEqual(names('car', [entry('Cat'), entry('Cargo'), entry('Car')]), ['Car', 'Cargo', 'Cat']);

const apps = ['Archive', 'Art', 'Artisan', 'Arc', 'Arrow', 'Arm'].map(name => entry(name));
apps[0].favorite = true;
assert.deepEqual(names('ar', apps, {
    groups: [['Art', 'Hidden'], ['Arm', 'Archive', 'Artisan', 'Arc', 'Arrow', 'Art']],
    members: new Set(['Artisan']),
    compareUsage: (a, b) => Number(b === 'Arrow') - Number(a === 'Arrow'),
}), ['Art', 'Artisan', 'Archive', 'Arrow', 'Arc', 'Arm']);

const lockResults = [
    entry('Clocks'),
    {name: 'Lock Screen', kind: 'settings'},
    {name: 'Lock Screen', kind: 'action'},
    entry('Screen Locker'),
    {name: 'Lock', kind: 'settings'},
];
assert.deepEqual(rankResults(lockResults, 'lock'), [
    lockResults[4], lockResults[3], lockResults[2], lockResults[1], lockResults[0],
], 'exact name, then word starts in kind order, then weak matches');
