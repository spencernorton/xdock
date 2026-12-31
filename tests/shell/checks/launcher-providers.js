import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

export async function run(t) {
    t.settings.set_enum('show-apps-action', 1);
    const {launcher} = t;
    await t.move(1, 1);
    launcher.open(t.dock.dash.showAppsButton);
    await t.wait(350);
    const {providers} = launcher._results;
    const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.search-providers'});
    settings.set_boolean('disable-external', true);
    t.equal(providers._load().length, 0, 'external search disabled');
    settings.set_boolean('disable-external', false);
    settings.set_strv('disabled', ['org.gnome.Settings.desktop', 'org.gnome.Calculator.desktop']);
    t.equal(providers._load().length, 0, 'individual providers disabled');
    settings.reset('disabled');
    // A provider as Shell makes it: every call goes through its proxy.
    const {quietProvider} = await t.load('launcherProviders.js');
    const calls = [];
    const real = quietProvider({
        proxy: {
            get_connection: () => ({}),
            GetInitialResultSetAsync: () => Promise.reject(new Error('No service')),
            ActivateResultAsync: (...args) => calls.push(args),
        },
        async getInitialResultSet(terms) {
            return (await this.proxy.GetInitialResultSetAsync(terms))[0];
        },
        activateResult(id, terms) {
            this.proxy.ActivateResultAsync(id, terms);
        },
    });
    t.equal([real.ready(), await real.getInitialResultSet(['a'])], [true, []], 'a service that is absent');
    real.activateResult('page', ['a']);
    t.equal(calls, [['page', ['a']]], 'opening a result reaches its service');

    // A service that never appears, and a launcher that goes away meanwhile.
    let asked = 0;
    providers.cancel();
    providers._load = () => [{id: 'org.gnome.Settings.desktop', ready: () => !++asked}];
    const timers = [];
    const {timeout_add: addTimer} = GLib;
    GLib.timeout_add = (...args) => {
        timers.push(addTimer(...args));
        return timers.at(-1);
    };
    providers.search('po', () => {});
    await t.until(() => asked > 1, 'waiting for the service');
    providers.cancel();
    GLib.timeout_add = addTimer;
    t.equal(timers.filter(id => GLib.MainContext.default().find_source_by_id(id)), [],
        'nothing waits after a cancel');
    providers.forget();

    const pending = [];
    let missing = 0;
    let activated = null;
    providers._load = () => [{
        id: 'org.gnome.Settings.desktop',
        getInitialResultSet: (terms, request) => new Promise(resolve =>
            pending.push({terms, request, resolve})),
        getResultMetas: () => [{
            name: 'Popup', id: 'page',
            createIcon: size => new St.Icon({icon_name: 'preferences-system', icon_size: size}),
        }],
    }, {
        id: 'org.gnome.Calculator.desktop',
        getInitialResultSet(terms) {
            if (terms[0] === '1+1')
                return ['sum', 'open'];
            missing++;
            throw new Error('No service');
        },
        getResultMetas: () => [{
            name: '1+1', id: 'sum', clipboardText: '2',
            createIcon: size => new St.Icon({icon_name: 'accessories-calculator', icon_size: size}),
        }, {
            name: 'Open in Calculator', id: 'open',
        }],
        activateResult(id) {
            activated = id;
        },
    }];

    const entry = launcher._entry;
    const selected = () => launcher._visibleButtons[launcher._selectedIndex];
    const edit = query => {
        entry.set_text(query);
        t.check(selected()?.app, 'an app is ready before returning from text-changed');
    };
    edit('po');
    edit('popup');
    t.equal(pending.length, 0, 'no provider calls while typing');
    await t.until(() => pending.length, 'delayed requests');
    t.equal(missing, 0, 'words are no sum');
    t.equal(pending[0].terms, ['popup'], 'only the latest query');
    const first = selected();
    pending.shift().resolve(['page']);
    await t.until(() => launcher._visibleButtons[0]._result.kind === 'settings', 'exact page first');
    t.check(selected() === first, 'late result preserves the selected app');
    edit('pop');
    await t.key(Clutter.KEY_Down);
    await t.key(Clutter.KEY_Down);
    const second = selected();
    t.check(second.has_key_focus(), 'keyboard focus on second result');
    await t.until(() => pending.length, 'second request');
    pending.shift().resolve(['page']);
    await t.until(() => launcher._visibleButtons.at(-1)._result.kind === 'settings', 'page appended');
    t.check(launcher._selectedIndex === 1 && selected() === second && second.has_key_focus(),
        'a late result cannot move keyboard selection');
    await t.key(Clutter.KEY_End);
    t.check(selected()._result.kind === 'settings', 'keyboard reaches an appended page');
    await t.key(Clutter.KEY_F10, Clutter.KEY_Shift_L);
    await t.until(() => launcher._iconMenuOpen, 'keyboard opens the page menu');
    await t.key(Clutter.KEY_Escape);
    await t.until(() => !launcher._iconMenuOpen, 'dismiss only the page menu');
    t.check(launcher.isOpen, 'the launcher retains its grab');
    t.check(!launcher._restoreFocusOnClose, 'and the focus');
    await t.wait(200);
    let layouts = 0;
    const render = launcher._results.render.bind(launcher._results);
    launcher._results.render = (...args) => {
        layouts++;
        return render(...args);
    };
    await t.type('up');
    t.equal(entry.get_text(), 'popup', 'typing survives row changes');
    t.equal(layouts, 2, 'one result layout per letter');
    launcher._results.render = render;
    await t.until(() => pending.length, 'in-flight query');
    const stale = pending.shift();
    await t.type(' test');
    t.check(stale.request.is_cancelled(), 'new letter cancels lookup');
    stale.resolve(['page']);
    t.equal(entry.get_text(), 'popup test', 'all keystrokes delivered');
    await t.until(() => pending.length, 'timeout request');
    const slow = pending.shift();
    await t.until(() => slow.request.is_cancelled(), 'one-second timeout', 1500);
    slow.resolve(['page']);
    await t.wait(100);
    t.check(launcher._visibleButtons.every(b => b.app), 'stale replies ignored');
    entry.set_text('1+1');
    await t.until(() => launcher._visibleButtons[0]?._result.kind === 'calculator', 'calculator result');
    t.equal(launcher._visibleButtons.map(b => b.accessible_name).filter(name => /Calc/.test(name)),
        ['1+1 = 2, Calculator'], 'the answer, and nothing else of the calculator');
    await t.key(Clutter.KEY_Down);
    await t.key(Clutter.KEY_Home);
    t.equal(selected()._result.kind, 'calculator', 'keyboard selects the answer');
    await t.key(Clutter.KEY_Return);
    await t.until(() => activated === 'sum', 'calculator activated');
    t.check(pending.shift().request.is_cancelled(), 'closing cancels outstanding provider');
    const copied = await new Promise(resolve => St.Clipboard.get_default()
        .get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => resolve(text)));
    t.equal(copied, '2', 'calculator copied the answer');
}
