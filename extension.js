// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {GLib} from './dependencies/gi.js';
import {DockInterface} from './dockInterface.js';
import {DockManager} from './docking.js';
import {Extension} from './dependencies/shell/extensions/extension.js';
import {Main} from './dependencies/shell/ui.js';

// We export this so it can be accessed by other extensions
export let dockManager;

const UBUNTU_DOCK = 'ubuntu-dock@ubuntu.com';

export default class XDockExtension extends Extension.Extension {
    constructor(metadata) {
        super(metadata);

        // For other add-ons, see docs/interface.md. It stays the same object
        // while the extension is switched off and on, as on every screen lock.
        this.docks = new DockInterface();
    }

    enable() {
        // Shell can resume an older extension-order reload after another
        // reload has restored this dock or the user has disabled it.
        if (dockManager?.extension === this ||
            Main.extensionManager.lookup(this.uuid)?.enabled === false)
            return;

        const manager = new DockManager(this, {
            onFailClosed: failedManager => {
                // A runtime capability loss destroys its manager before GNOME
                // calls disable(). Do not leave the exported integration point
                // referring to that destroyed object in the meantime.
                if (dockManager === failedManager)
                    dockManager = null;
            },
        });
        if (manager.destroyed)
            return;

        dockManager = manager;
        this.docks.follow(manager);
        // The Shell ends without disabling its extensions, and runs its main
        // loop once more after it destroyed its actors. Its 'shutdown' signal
        // comes too late to disable anything, so follow the first actor to go.
        this._uiGroupId = Main.layoutManager.uiGroup.connect('destroy', () => this.disable());
        this._queueUbuntuDock(() => this._replaceUbuntuDock());
    }

    // Ubuntu starts a dock of its own in every session. XDock takes its place
    // once and remembers that: whoever switches it on again keeps it.
    _replaceUbuntuDock() {
        const other = Main.extensionManager.lookup(UBUNTU_DOCK);
        const settings = this.getSettings('org.gnome.shell.extensions.xdock');
        if (!other || settings.get_string('ubuntu-dock') !== 'unseen')
            return;

        settings.set_string('ubuntu-dock', other.enabled ? 'replaced' : 'kept');
        if (other.enabled)
            Main.extensionManager.disableExtension(UBUNTU_DOCK);
    }

    // Nobody is left without a dock when XDock is switched off.
    _returnUbuntuDock() {
        const settings = this.getSettings('org.gnome.shell.extensions.xdock');
        if (settings.get_string('ubuntu-dock') !== 'replaced')
            return;

        settings.reset('ubuntu-dock');
        Main.extensionManager.enableExtension(UBUNTU_DOCK);
    }

    // Shell is still working through its list of extensions while it calls
    // enable() and disable(), so change that list afterwards.
    _queueUbuntuDock(change) {
        if (this._ubuntuDockId)
            GLib.source_remove(this._ubuntuDockId);
        this._ubuntuDockId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._ubuntuDockId = 0;
            change();
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        const manager = dockManager;
        if (manager?.extension && manager.extension !== this)
            return;

        if (this._uiGroupId)
            Main.layoutManager.uiGroup.disconnect(this._uiGroupId);
        this._uiGroupId = 0;

        try {
            manager?.destroy();
        } finally {
            // Keep the exported manager available to normal destroy callbacks,
            // matching the extension's historical disable semantics.
            if (dockManager === manager)
                dockManager = null;
        }

        if (this._ubuntuDockId)
            GLib.source_remove(this._ubuntuDockId);
        this._ubuntuDockId = 0;
        // At a screen lock XDock stays enabled and only pauses.
        if (Main.extensionManager.lookup(this.uuid)?.enabled === false)
            this._queueUbuntuDock(() => this._returnUbuntuDock());
    }
}
