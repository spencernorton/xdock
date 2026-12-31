// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {Meta} from './dependencies/gi.js';
import {Utils} from './imports.js';

const FIELDS = ['monitor', 'side', 'x', 'y', 'width', 'height', 'shown', 'hides', 'actor'];

/**
 * What other add-ons may know about the docks and do with them, documented in
 * docs/interface.md. Nothing else of XDock is meant for them.
 */
export class DockInterface {
    #manager = null;
    #last = [];
    #callbacks = new Map();
    #lastId = 0;
    #laterId = 0;

    get version() {
        return 1;
    }

    list() {
        const docks = this.#manager?.docks ?? [];
        return Object.freeze(docks.map(dock => {
            const {x1, y1, x2, y2} = dock.staticBox;
            return Object.freeze({
                monitor: dock.monitorIndex,
                side: dock.position,
                x: x1,
                y: y1,
                width: x2 - x1,
                height: y2 - y1,
                shown: dock.isShown,
                hides: this.#manager.settings.hideMode,
                actor: dock,
            });
        }));
    }

    get(monitorIndex) {
        return this.list().find(({monitor}) => monitor === monitorIndex) ?? null;
    }

    show(monitorIndex) {
        return this.#manager?.getDockByMonitor(monitorIndex)?.reveal() ?? false;
    }

    connect(signal, callback) {
        if (signal !== 'changed' || typeof callback !== 'function')
            throw new Error(`XDock's docks have no signal '${signal}' to connect to this`);

        this.#callbacks.set(++this.#lastId, callback);
        return this.#lastId;
    }

    disconnect(id) {
        this.#callbacks.delete(id);
    }

    /**
     * For the extension only: report the docks of this manager until it goes.
     *
     * @param {DockManager} manager the manager of the enabled extension
     */
    follow(manager) {
        this.#manager = manager;
        for (const signal of ['docks-ready', 'docks-destroyed', 'dock-changed'])
            manager.connect(signal, () => this.#queueChanged());
        manager.connect('destroy', () => {
            if (this.#manager === manager)
                this.#manager = null;
            this.#queueChanged();
        });
        this.#queueChanged();
    }

    #queueChanged() {
        if (this.#laterId)
            return;

        this.#laterId = Utils.laterAdd(Meta.LaterType.BEFORE_REDRAW, () => {
            this.#laterId = 0;
            this.#emitChanged();
            return false;
        });
    }

    #emitChanged() {
        // A new dock gets its place in the frame that follows, and reports it.
        if (this.#manager?.docks.some(dock => dock.mapped && !dock.hasStaticBox))
            return;

        const docks = this.list();
        const same = docks.length === this.#last.length &&
            docks.every((dock, i) => FIELDS.every(field => dock[field] === this.#last[i][field]));
        if (same)
            return;

        this.#last = docks;
        for (const callback of [...this.#callbacks.values()]) {
            try {
                callback(this);
            } catch (error) {
                logError(error, 'A listener of XDock\'s docks failed');
            }
        }
    }
}
