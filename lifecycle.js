// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

/**
 * Run teardown operations independently so one failure cannot prevent the
 * remaining resources from being released.
 *
 * @param {Array<[string, Function]>} tasks cleanup name/callback pairs
 * @param {Function} [onError] optional error reporter
 * @returns {Array<{name: string, error: Error}>} the failed cleanup operations
 */
export function runCleanupTasks(tasks, onError = null) {
    const errors = [];

    for (const [name, cleanup] of tasks) {
        try {
            const nestedErrors = cleanup();
            if (Array.isArray(nestedErrors)) {
                for (const nested of nestedErrors) {
                    if (!nested?.error)
                        continue;
                    errors.push({
                        name: `${name}: ${nested.name ?? 'nested cleanup'}`,
                        error: nested.error,
                    });
                }
            }
        } catch (error) {
            errors.push({name, error});

            try {
                onError?.(error, name);
            } catch {
                // Error reporting must never interrupt the remaining cleanup.
            }
        }
    }

    return errors;
}

/**
 * Start a part the dock can do without. What a GNOME release renames or
 * removes then costs that part, and not the dock.
 *
 * @param {string} name what is missing without it, for the log
 * @param {Function} start starts the part, and throws when it cannot
 * @param {Function} [undo] takes back what `start` did before it threw
 * @returns {*} what `start` returned, or null without the part
 */
export function startFeature(name, start, undo = () => {}) {
    try {
        return start() ?? null;
    } catch (error) {
        logError(error, `XDock goes on without ${name}`);
        runCleanupTasks([[name, undo]], failure => logError(failure, `Taking back ${name}`));
        return null;
    }
}

/**
 * Own one scheduled callback. Deactivation suppresses both new work and a
 * callback that races cancellation; a failed cancellation retains its id for
 * a later retry.
 */
export class DeferredTask {
    constructor(schedule, cancel) {
        this._schedule = schedule;
        this._cancel = cancel;
        this._active = true;
        this._id = null;
    }

    get pending() {
        return this._id !== null;
    }

    schedule(callback) {
        if (!this._active || this.pending)
            return false;

        this._id = this._schedule(() => {
            this._id = null;
            if (this._active)
                callback();
        });
        return true;
    }

    cancel() {
        if (!this.pending)
            return false;

        const id = this._id;
        this._cancel(id);
        if (this._id === id)
            this._id = null;
        return true;
    }

    deactivate() {
        this._active = false;
        return this.cancel();
    }
}
