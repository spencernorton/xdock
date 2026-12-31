// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {Clutter, GLib, GObject, Shell} from './dependencies/gi.js';
import {Main} from './dependencies/shell/ui.js';

// A tap opens the overview, and Super with another key is quicker than this.
const HOLD_TIME = 500;
// The Shell learns of the tap right after the key went up.
const TAP_TIME = 100;

const {
    MOD4_MASK: SUPER, SHIFT_MASK, CONTROL_MASK, MOD1_MASK,
    BUTTON1_MASK, BUTTON2_MASK, BUTTON3_MASK,
} = Clutter.ModifierType;
const OTHERS = SHIFT_MASK | CONTROL_MASK | MOD1_MASK | BUTTON1_MASK | BUTTON2_MASK | BUTTON3_MASK;

/**
 * Tells when Super is held down by itself, and when it is let go.
 */
export class HeldSuper {
    constructor({onHeld, onReleased}) {
        this._onHeld = onHeld;
        this._onReleased = onReleased;
        this._holdId = 0;
        this._tapId = 0;
        this._held = false;

        this._keymap = global.stage.get_context().get_backend().get_default_seat().get_keymap();
        this._keymap.connectObject('state-changed', () => this._onStateChanged(), this);
        // Super and a mouse button moves or resizes a window.
        global.display.connectObject('grab-op-begin', () => this._end(), this);
    }

    _onStateChanged() {
        const [, , state] = global.get_pointer();
        if (!(state & SUPER))
            this._end();
        else if (state & OTHERS)
            this._cancelHold();
        else if (!this._held && !this._holdId)
            this._holdId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOLD_TIME, () => this._begin());
    }

    _begin() {
        this._holdId = 0;
        const [, , state] = global.get_pointer();
        const {NORMAL, OVERVIEW} = Shell.ActionMode;
        if (state & SUPER && !(state & OTHERS) && Main.actionMode & (NORMAL | OVERVIEW)) {
            this._held = true;
            this._ignoreTap();
            this._onHeld();
        }
        return GLib.SOURCE_REMOVE;
    }

    _end() {
        this._cancelHold();
        if (!this._held)
            return;

        this._held = false;
        this._tapId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TAP_TIME, () => {
            this._heedTap();
            return GLib.SOURCE_REMOVE;
        });
        this._onReleased();
    }

    _cancelHold() {
        if (this._holdId)
            GLib.source_remove(this._holdId);
        this._holdId = 0;
    }

    // Letting go after a look at the numbers is not a tap on Super, although
    // Mutter calls it one however long the key was down.
    _ignoreTap() {
        if (this._tapId)
            GLib.source_remove(this._tapId);
        else
            GObject.signal_handlers_block_matched(global.display, {signalId: 'overlay-key'});
        this._tapId = 0;
    }

    _heedTap() {
        this._tapId = 0;
        GObject.signal_handlers_unblock_matched(global.display, {signalId: 'overlay-key'});
    }

    destroy() {
        this._keymap.disconnectObject(this);
        global.display.disconnectObject(this);
        this._end();
        if (this._tapId) {
            GLib.source_remove(this._tapId);
            this._heedTap();
        }
    }
}
