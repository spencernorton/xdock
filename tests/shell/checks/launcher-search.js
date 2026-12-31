import {queries} from './launcher-search.data/queries.js';

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(300);
    // Keep the distribution's installed apps out of the rankings.
    launcher._catalog = launcher._catalog.filter(entry => entry.id.startsWith('rank-'));
    const hits = {};
    const misses = [];
    for (const [query, expected] of Object.entries({...queries, display: /Settings/})) {
        launcher._entry.set_text(query);
        const apps = launcher._visibleButtons.filter(button => button._result.kind === undefined);
        const ids = apps.map(button => button.app.get_id());
        t.check(ids.every(id => id.startsWith('rank-')), 'only catalog results');
        t.equal(new Set(ids).size, ids.length, 'unique results');
        hits[query] = launcher._visibleButtons[0]?.app?.get_name() ?? '';
        if (!expected.test(hits[query]))
            misses.push(query);
    }
    t.equal(misses, [], JSON.stringify(hits));
    launcher.close({animate: false});
    await t.wait(300);
}
