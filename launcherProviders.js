// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {loadRemoteSearchProviders} from 'resource:///org/gnome/shell/ui/remoteSearch.js';

import {Gio, GLib, St} from './dependencies/gi.js';

const DELAY = 140;
const TIMEOUT = 1000;
const KINDS = new Map([
    ['org.gnome.Settings.desktop', 'settings'],
    ['org.gnome.Calculator.desktop', 'calculator'],
]);

export function actionResults(actions, query) {
    return actions.getMatchingActions(query.trim().split(/\s+/)).map(id => ({
        id: `action:${id}`,
        kind: 'action',
        name: actions.getName(id),
        createIcon: size => new St.Icon({icon_name: actions.getIconName(id), icon_size: size}),
        activate: () => actions.activateAction(id),
    }));
}

// Shell logs even an absent service. Treat a failed lookup as an empty
// reply at the proxy boundary, retaining Shell's metadata and icon decoding.
export function quietProvider(provider) {
    const {proxy} = provider;
    const remote = Object.create(provider);
    // The loader returns before its asynchronous D-Bus initialization finishes.
    remote.ready = () => proxy.get_connection() !== null;
    remote.proxy = {
        GetInitialResultSetAsync: (...args) =>
            proxy.GetInitialResultSetAsync(...args).catch(() => [[]]),
        GetResultMetasAsync: (...args) =>
            proxy.GetResultMetasAsync(...args).catch(() => [[]]),
        ActivateResultAsync: (...args) => proxy.ActivateResultAsync(...args),
    };
    return remote;
}

export class LauncherProviders {
    _timer = 0;
    _request = null;
    _providers = null;
    _waiting = new Set();

    cancel() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._request?.cancel();
        this._request = null;
        this._waiting.forEach(id => GLib.source_remove(id));
        this._waiting.clear();
    }

    // Search settings and apps can change until the next search begins.
    forget() {
        this.cancel();
        this._providers = null;
    }

    _load() {
        this._settings ??= new Gio.Settings({schema_id: 'org.gnome.desktop.search-providers'});
        return loadRemoteSearchProviders(this._settings)
            .filter(provider => KINDS.has(provider.id))
            .map(quietProvider);
    }

    search(query, append) {
        this.cancel();
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DELAY, () => {
            const request = new Gio.Cancellable();
            this._request = request;
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIMEOUT, () => {
                this._timer = 0;
                this.cancel();
                return GLib.SOURCE_REMOVE;
            });
            const terms = query.trim().split(/\s+/);
            this._providers ??= this._load();
            for (const provider of this._providers) {
                const kind = KINDS.get(provider.id);
                // The calculator also reads words as sums, "he" as h times e.
                if (kind !== 'calculator' || /\d/.test(query))
                    this._query(provider, kind, terms, request, append);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    async _query(provider, kind, terms, request, append) {
        let results;
        try {
            if (provider.ready && !provider.ready()) {
                await new Promise(resolve => {
                    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                        if (!provider.ready())
                            return GLib.SOURCE_CONTINUE;
                        this._waiting.delete(id);
                        resolve();
                        return GLib.SOURCE_REMOVE;
                    });
                    this._waiting.add(id);
                });
            }
            const ids = await provider.getInitialResultSet(terms, request);
            if (!ids.length || request.is_cancelled())
                return;
            const metas = await provider.getResultMetas(ids, request);
            // Of the calculator only the answer, without its "Open in Calculator".
            results = metas.filter(meta => meta.id && meta.name &&
                (kind !== 'calculator' || meta.clipboardText)).map(meta => ({
                kind,
                id: `${kind}:${meta.id}`,
                name: kind === 'calculator' ? `${meta.name} = ${meta.clipboardText}` : meta.name,
                createIcon: size => meta.createIcon?.(size) ??
                    new St.Icon({gicon: provider.appInfo.get_icon(), icon_size: size}),
                activate() {
                    if (kind === 'calculator')
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, meta.clipboardText);
                    provider.activateResult(meta.id, terms);
                },
            }));
        } catch {
            return;
        }
        if (results.length && !request.is_cancelled())
            append(results);
    }
}
