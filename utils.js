import {
    Clutter,
    GLib,
    Gio,
    GObject,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    Docking,
} from './imports.js';

import {runCleanupTasks} from './lifecycle.js';

const {_gi: Gi} = imports;

export const SignalsHandlerFlags = Object.freeze({
    NONE: 0,
    CONNECT_AFTER: 1,
});

const GENERIC_KEY = Symbol('generic');

/**
 * Simplify global signals and function injections handling
 * abstract class
 */
const BasicHandler = class XDockBasicHandler {
    constructor(parentObject) {
        this._storage = Object.create(null);

        if (parentObject) {
            if (!(parentObject.connect instanceof Function))
                throw new TypeError('Not a valid parent object');

            if (!(parentObject instanceof GObject.Object) ||
                GObject.signal_lookup('destroy', parentObject.constructor.$gtype)) {
                this._parentObject = parentObject;
                this._destroyId = parentObject.connect('destroy', () => this.destroy());
            }
        }
    }

    add(...args) {
        // Convert arguments object to array, concatenate with generic
        // Call addWithLabel with ags as if they were passed arguments
        this.addWithLabel(GENERIC_KEY, ...args);
    }

    clear() {
        return runCleanupTasks(
            Object.getOwnPropertySymbols(this._storage).map(label => [
                label.description ?? 'unlabelled handler',
                () => this._removeLabel(label),
            ]));
    }

    destroy() {
        const parentObject = this._parentObject;
        this._parentObject = null;

        return runCleanupTasks([
            ['parent destroy signal', () => parentObject?.disconnect(this._destroyId)],
            ['registered handlers', () => this.clear()],
        ], (error, operation) => logError(error, `Destroying ${operation}`));
    }

    addWithLabel(label, ...args) {
        if (typeof label !== 'symbol')
            throw new Error(`Invalid label ${label}, must be a symbol`);

        let argsArray = [...args];
        if (argsArray.every(arg => !Array.isArray(arg)))
            argsArray = [argsArray];

        if (this._storage[label] === undefined)
            this._storage[label] = [];

        // Skip first element of the arguments
        for (const argArray of argsArray) {
            if (argArray.length < 3)
                throw new Error('Unexpected number of arguments');
            const item = this._storage[label];
            try {
                item.push(this._create(...argArray));
            } catch (error) {
                // A signal that is gone only stays silent. Half a set of
                // changed functions can be worse than none, so whoever wants
                // them has to hear of it and take back the others.
                if (!(this instanceof GlobalSignalsHandler))
                    throw error;
                logError(error);
            }
        }
    }

    removeWithLabel(label) {
        const errors = this._removeLabel(label);

        // Preserve the old direct-call contract after attempting every item.
        if (errors.length)
            throw errors[0].error;
        return errors;
    }

    _removeLabel(label) {
        const items = this._storage[label] ?? [];
        // Remove the current batch up front so a re-entrant add gets a fresh
        // list. Failed removals are restored below instead of being discarded:
        // a later clear()/destroy() must still be able to retry ownership that
        // remains live after a transient disconnect/restoration failure.
        delete this._storage[label];
        const failedItems = new Set();

        const errors = runCleanupTasks(
            [...items].reverse().map((item, index) => [
                `${label.description ?? 'unlabelled handler'} #${index + 1}`,
                () => {
                    try {
                        this._remove(item);
                    } catch (error) {
                        failedItems.add(item);
                        throw error;
                    }
                },
            ]),
            (error, item) => logError(error, `Removing ${item}`));

        const retained = items.filter(item => failedItems.has(item));
        const addedDuringRemoval = this._storage[label] ?? [];
        if (retained.length || addedDuringRemoval.length)
            this._storage[label] = [...retained, ...addedDuringRemoval];
        return errors;
    }

    blockWithLabel(label) {
        (this._storage[label] || []).forEach(item => this._block(item));
    }

    unblockWithLabel(label) {
        (this._storage[label] || []).forEach(item => this._unblock(item));
    }

    // Virtual methods to be implemented by subclass

    /**
     * Create single element to be stored in the storage structure
     *
     * @param _object
     * @param _element
     * @param _callback
     */
    _create(_object, _element, _callback) {
        throw new GObject.NotImplementedError(`_create in ${this.constructor.name}`);
    }

    /**
     * Correctly delete single element
     *
     * @param _item
     */
    _remove(_item) {
        throw new GObject.NotImplementedError(`_remove in ${this.constructor.name}`);
    }

    /**
     * Block single element
     *
     * @param _item
     */
    _block(_item) {
        throw new GObject.NotImplementedError(`_block in ${this.constructor.name}`);
    }

    /**
     * Unblock single element
     *
     * @param _item
     */
    _unblock(_item) {
        throw new GObject.NotImplementedError(`_unblock in ${this.constructor.name}`);
    }
};

/**
 * Manage global signals
 */
export class GlobalSignalsHandler extends BasicHandler {
    _create(object, event, callback, flags = SignalsHandlerFlags.NONE) {
        if (!object)
            throw new Error('Impossible to connect to an invalid object');

        const after = flags === SignalsHandlerFlags.CONNECT_AFTER;
        const connector = after ? object.connect_after : object.connect;

        if (!connector) {
            throw new Error(`Requested to connect to signal '${event}', ` +
                `but no implementation for 'connect${after ? '_after' : ''}' ` +
                `found in ${object.constructor.name}`);
        }

        const isDestroy = event === 'destroy';
        const isParentObject = object === this._parentObject;

        if (isDestroy && !isParentObject) {
            const originalCallback = callback;
            callback = (...args) => {
                this._removeForObject(object);
                originalCallback(...args);
            };
        }
        const id = connector.call(object, event, callback);

        if (isDestroy && isParentObject) {
            this._parentObject.disconnect(this._destroyId);
            this._destroyId =
                this._parentObject.connect('destroy', () => this.destroy());
        }

        return [object, id];
    }

    _removeForObject(object) {
        Object.getOwnPropertySymbols(this._storage).forEach(label =>
            (this._storage[label] = this._storage[label].filter(it => {
                if (it[0] !== object)
                    return true;
                this._remove(it);
                return false;
            })));
    }

    _remove(item) {
        const [object, id] = item;
        object.disconnect(id);
    }

    _block(item) {
        const [object, id] = item;

        if (object instanceof GObject.Object)
            GObject.Object.prototype.block_signal_handler.call(object, id);
    }

    _unblock(item) {
        const [object, id] = item;

        if (object instanceof GObject.Object)
            GObject.Object.prototype.unblock_signal_handler.call(object, id);
    }
}

/**
 * Manage function injection: both instances and prototype can be overridden
 * and restored
 */
// StScrollView disposes its adjustments before its actor tree has finished
// destroying. A sibling label's theme invalidation can then re-enter
// style_changed and recreate the fade effect with NULL adjustments (Shell 50).
// Keep normal styling while alive and stop native styling at the destroy
// boundary, before StScrollView releases those adjustments.
export const DockScrollView = GObject.registerClass(
class DockScrollView extends St.ScrollView {
    _init(params = {}) {
        super._init(params);
        this._styleAlive = true;
        this.connect('destroy', () => (this._styleAlive = false));
    }

    vfunc_style_changed() {
        if (this._styleAlive)
            super.vfunc_style_changed();
    }
});

// Clutter snapshots its pending relayout list. A floating label destroyed by
// an icon's layout/theme callback can still be in that snapshot. Keep its
// native text alive until the layout returns, then dispose it in an idle.
export function deferActorDestroy(actor) {
    const destroy = actor.destroy.bind(actor);
    let pending = 0;
    let destroyed = false;
    actor.connect('destroy', () => {
        destroyed = true;
        if (pending)
            GLib.source_remove(pending);
        pending = 0;
    });
    actor.destroy = () => {
        if (destroyed || pending)
            return;
        actor.hide();
        pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            pending = 0;
            destroy();
            return GLib.SOURCE_REMOVE;
        });
    };
}

export class InjectionsHandler extends BasicHandler {
    _create(object, name, injectedFunction) {
        const original = object[name];

        if (!(original instanceof Function))
            throw new Error(`${object.constructor?.name} has no function ${name}()`);

        const injection = {active: true, inherited: !Object.hasOwn(object, name)};
        injection.replacement = function (...args) {
            return injection.active
                ? injectedFunction.call(this, original, ...args)
                : original.apply(this, args);
        };
        object[name] = injection.replacement;
        return [object, name, original, injection];
    }

    _remove(item) {
        const [object, name, original, injection] = item;
        injection.active = false;
        // Another extension may have wrapped ours since. Leave its wrapper in
        // place: ours now only passes the call on.
        if (object[name] !== injection.replacement)
            return;
        if (injection.inherited)
            delete object[name];
        else
            object[name] = original;
    }
}

/**
 * Manage vfunction injection: both instances and prototype can be overridden
 * and restored
 */
// GJS keeps every function that was ever hooked into a virtual function, with
// everything the function can reach. So each place has one function for good,
// which knows nothing itself and asks its slot what to do.
const vfuncSlots = new WeakMap();

function getVFuncSlot(prototype, name) {
    if (!vfuncSlots.has(prototype))
        vfuncSlots.set(prototype, new Map());
    const slots = vfuncSlots.get(prototype);
    if (!slots.has(name)) {
        const slot = {injected: null, original: null};
        /* eslint-disable no-invalid-this */
        slot.callInjected = function (...args) {
            return (slot.injected ?? slot.original).call(this, ...args);
        };
        slot.callOriginal = function (...args) {
            return slot.original.call(this, ...args);
        };
        /* eslint-enable no-invalid-this */
        slots.set(name, slot);
    }
    return slots.get(name);
}

export class VFuncInjectionsHandler extends BasicHandler {
    _create(prototype, name, injectedFunction) {
        const original = prototype[`vfunc_${name}`];
        if (!(original instanceof Function))
            throw new Error(`${prototype.constructor?.name} has no virtual function ${name}`);
        const slot = getVFuncSlot(prototype, name);
        slot.original = original;
        slot.injected = injectedFunction;
        this._replaceVFunc(prototype, name, slot.callInjected);
        return [prototype, name];
    }

    _remove(item) {
        const [prototype, name] = item;
        const slot = getVFuncSlot(prototype, name);
        slot.original = prototype[`vfunc_${name}`];
        slot.injected = null;
        try {
            // This may fail if trying to reset to a never-overridden vfunc
            // as gjs doesn't consider it a function, even if it's true that
            // slot.original instanceof Function.
            this._replaceVFunc(prototype, name, slot.original);
        } catch {
            try {
                this._replaceVFunc(prototype, name, slot.callOriginal);
            } catch (e) {
                logError(e, `Removing vfunc_${name}`);
            }
        }
    }

    _replaceVFunc(prototype, name, func) {
        if (Gi.gobject_prototype_symbol && Gi.gobject_prototype_symbol in prototype)
            prototype = prototype[Gi.gobject_prototype_symbol];

        return prototype[Gi.hook_up_vfunc_symbol](name, func);
    }
}

/**
 * Manage properties injection: both instances and prototype can be overridden
 * and restored
 */
export class PropertyInjectionsHandler extends BasicHandler {
    constructor(parentObject, params) {
        super(parentObject);
        this._params = params;
    }

    _create(instance, name, injectedPropertyDescriptor) {
        if (!this._params?.allowNewProperty && !(name in instance))
            throw new Error(`${instance.constructor?.name} has no property '${name}'`);

        const {prototype} = instance.constructor;
        const originalPropertyDescriptor = Object.getOwnPropertyDescriptor(prototype, name) ??
            Object.getOwnPropertyDescriptor(instance, name);

        const keptDescriptor = {...originalPropertyDescriptor};
        if ('get' in injectedPropertyDescriptor) {
            // A property has either a value or a getter.
            delete keptDescriptor.value;
            delete keptDescriptor.writable;
        }

        Object.defineProperty(instance, name, {
            ...keptDescriptor,
            ...injectedPropertyDescriptor,
            ...{configurable: true},
        });
        return [instance, name, originalPropertyDescriptor];
    }

    _remove(item) {
        const [instance, name, originalPropertyDescriptor] = item;
        if (originalPropertyDescriptor)
            Object.defineProperty(instance, name, originalPropertyDescriptor);
        else
            delete instance[name];
    }
}

/**
 * Return the actual position reverseing left and right in rtl
 */
export function getPosition() {
    const position = Docking.DockManager.settings.dockPosition;
    if (Clutter.get_default_text_direction() === Clutter.TextDirection.RTL) {
        if (position === St.Side.LEFT)
            return St.Side.RIGHT;
        else if (position === St.Side.RIGHT)
            return St.Side.LEFT;
    }
    return position;
}

/**
 * Convert a signal handler with n value parameters (that is, excluding the
 * signal source parameter) to an array of n handlers that are each responsible
 * for receiving one of the n values and calling the original handler with the
 * most up-to-date arguments.
 *
 * @param handler
 */
export function splitHandler(handler) {
    if (handler.length > 30)
        throw new Error('too many parameters');

    const count = handler.length - 1;
    let missingValueBits = (1 << count) - 1;
    const values = Array.from({length: count});
    return values.map((_ignored, i) => {
        const mask = ~(1 << i);
        return (obj, value) => {
            values[i] = value;
            missingValueBits &= mask;
            if (missingValueBits === 0)
                handler(obj, ...values);
        };
    });
}

/**
 * Construct a map of gtk application window object paths to MetaWindows.
 */
export function getWindowsByObjectPath() {
    const windowsByObjectPath = new Map();
    const {workspaceManager} = global;
    const workspaces = [...new Array(workspaceManager.nWorkspaces)].map(
        (_c, i) => workspaceManager.get_workspace_by_index(i));

    workspaces.forEach(ws => {
        ws.list_windows().forEach(w => {
            const path = w.get_gtk_window_object_path();
            if (path)
                windowsByObjectPath.set(path, w);
        });
    });

    return windowsByObjectPath;
}

/**
 * Re-implements shell_app_compare so that can be used to resort running apps
 *
 * @param appA
 * @param appB
 */
export function shellAppCompare(appA, appB) {
    if (appA.state !== appB.state) {
        if (appA.state === Shell.AppState.RUNNING)
            return -1;
        return 1;
    }

    const windowsA = appA.get_windows();
    const windowsB = appB.get_windows();

    const isMinimized = windows => !windows.some(w => w.showing_on_its_workspace());
    const minimizedB = isMinimized(windowsB);
    if (isMinimized(windowsA) !== minimizedB) {
        if (minimizedB)
            return -1;
        return 1;
    }

    if (appA.state === Shell.AppState.RUNNING) {
        if (windowsA.length && !windowsB.length)
            return -1;
        else if (!windowsA.length && windowsB.length)
            return 1;

        const lastUserTime = windows =>
            Math.max(...windows.map(w => w.get_user_time()));
        return lastUserTime(windowsB) - lastUserTime(windowsA);
    }

    return 0;
}

/**
 * Re-implements shell_app_compare_windows
 *
 * @param winA
 * @param winB
 */
export function shellWindowsCompare(winA, winB) {
    const activeWorkspace = global.workspaceManager.get_active_workspace();
    const wsA = winA.get_workspace() === activeWorkspace;
    const wsB = winB.get_workspace() === activeWorkspace;

    if (wsA && !wsB)
        return -1;
    else if (!wsA && wsB)
        return 1;

    const visA = winA.showing_on_its_workspace();
    const visB = winB.showing_on_its_workspace();

    if (visA && !visB)
        return -1;
    else if (!visA && visB)
        return 1;

    return winB.get_user_time() - winA.get_user_time();
}

export const CancellableChild = GObject.registerClass({
    Properties: {
        'parent': GObject.ParamSpec.object(
            'parent', 'parent', 'parent',
            GObject.ParamFlags.READWRITE | GObject.ParamFlags.CONSTRUCT_ONLY,
            Gio.Cancellable.$gtype),
    },
},
class CancellableChild extends Gio.Cancellable {
    _init(parent) {
        if (parent && !(parent instanceof Gio.Cancellable))
            throw TypeError('Not a valid cancellable');

        super._init({parent});

        if (parent?.is_cancelled()) {
            this.cancel();
            return;
        }

        this._connectToParent();
    }

    _connectToParent() {
        this._connectId = this.parent?.connect(() => {
            this._realCancel();

            if (this._disconnectIdle)
                return;

            this._disconnectIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                delete this._disconnectIdle;
                this._disconnectFromParent();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _disconnectFromParent() {
        if (this._connectId && !this._disconnectIdle) {
            this.parent.disconnect(this._connectId);
            delete this._connectId;
        }
    }

    _realCancel() {
        Gio.Cancellable.prototype.cancel.call(this);
    }

    cancel() {
        this._disconnectFromParent();
        this._realCancel();
    }
});

export function getMonitorManager() {
    return global.backend.get_monitor_manager();
}

export function laterAdd(laterType, callback) {
    return global.compositor.get_laters().add(laterType, callback);
}

export function laterRemove(id) {
    global.compositor.get_laters().remove(id);
}

export const clamp = (v, m, M) => Math.min(Math.max(v, m), M);
