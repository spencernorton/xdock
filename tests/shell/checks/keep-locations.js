// timeout: 60
// Trash and a stand-in mounted volume appear on the dock, react to actions,
// and go away without touching real mounts.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

const FakeMount = GObject.registerClass({
    Implements: [Gio.Mount],
}, class FakeMount extends GObject.Object {
    _init(name, uri, onUnmount) {
        super._init();
        this._name = name;
        this._location = Gio.File.new_for_uri(uri);
        this._icon = Gio.ThemedIcon.new('drive-removable-media-symbolic');
        this._volume = null;
        this._onUnmount = onUnmount;
        this.unmountCalls = 0;
    }

    vfunc_get_root() {
        return this._location;
    }

    vfunc_get_default_location() {
        return this._location;
    }

    vfunc_get_name() {
        return this._name;
    }

    vfunc_get_icon() {
        return this._icon;
    }

    vfunc_get_symbolic_icon() {
        return this._icon;
    }

    vfunc_get_uuid() {
        return 'standin-usb-uuid';
    }

    vfunc_get_volume() {
        return this._volume;
    }

    vfunc_get_drive() {
        return null;
    }

    vfunc_can_unmount() {
        return true;
    }

    vfunc_can_eject() {
        return false;
    }

    is_shadowed() {
        return false;
    }

    unmount_with_operation(flags, _op, _cancellable, callback) {
        this.unmountCalls++;
        this.unmountFlags = flags;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._onUnmount?.();
            callback?.(this, null);
            return GLib.SOURCE_REMOVE;
        });
    }

    unmount_with_operation_finish() {
        return true;
    }

    eject_with_operation(_flags, _op, _cancellable, callback) {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            callback?.(this, null);
            return GLib.SOURCE_REMOVE;
        });
    }

    eject_with_operation_finish() {
        return true;
    }
});

const FakeVolume = GObject.registerClass({
    Implements: [Gio.Volume],
}, class FakeVolume extends GObject.Object {
    _init(name, mount) {
        super._init();
        this._name = name;
        this._mount = mount;
        this._icon = Gio.ThemedIcon.new('drive-removable-media-symbolic');
        if (mount)
            mount._volume = this;
    }

    vfunc_get_name() {
        return this._name;
    }

    vfunc_get_icon() {
        return this._icon;
    }

    vfunc_get_symbolic_icon() {
        return this._icon;
    }

    vfunc_get_uuid() {
        return 'standin-usb-uuid';
    }

    vfunc_get_drive() {
        return null;
    }

    vfunc_get_mount() {
        return this._mount;
    }

    vfunc_can_mount() {
        return true;
    }

    vfunc_can_eject() {
        return false;
    }

    vfunc_should_automount() {
        return false;
    }

    vfunc_get_identifier() {
        return 'standin';
    }

    vfunc_enumerate_identifiers() {
        return [];
    }

    vfunc_get_activation_root() {
        return this._mount?.get_default_location() ?? null;
    }

    mount(_flags, _op, _cancellable, callback) {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            callback?.(this, null);
            return GLib.SOURCE_REMOVE;
        });
    }

    mount_finish() {
        return true;
    }

    eject_with_operation(_flags, _op, _cancellable, callback) {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            callback?.(this, null);
            return GLib.SOURCE_REMOVE;
        });
    }

    eject_with_operation_finish() {
        return true;
    }
});

export async function run(t) {
    let fakeVolume = null;
    try {
        t.settings.set_boolean('dock-fixed', true);
        t.settings.set_boolean('show-trash', true);
        t.settings.set_boolean('show-mounts', true);
        t.settings.set_boolean('show-mounts-only-mounted', true);
        await t.until(() => t.dock?.getDockState() === 2, 'fixed dock shown');

        // --- Trash: appears, reacts, and goes ---
        const findTrash = () => t.dock.dash.getAppIcons().find(i => i.app.isTrash) ?? null;
        const trashIcon = await t.until(findTrash, 'Trash icon to appear on dock');
        const trashInfo = trashIcon.app.appInfo;

        // React to a click via a stand-in handler (never open a real file manager).
        const openedUris = [];
        trashInfo._handlerApp = {
            launch_uris(uris) {
                openedUris.push(...uris);
                return true;
            },
        };
        await t.click(...t.middle(trashIcon));
        await t.until(() => openedUris.includes('trash:///'), 'Trash click to launch trash:///');

        // React to becoming non-empty: menu offers Empty Trash with item count,
        // and clears it again when Trash becomes empty.
        trashInfo.item_count = 3;
        trashInfo.empty = false;
        trashIcon.popupMenu();
        await t.until(() => trashIcon._menu?.isOpen, 'Trash menu to open');
        const hasEmptyAction = trashIcon._menu._getMenuItems().some(
            item => item.label?.text?.includes('Empty Trash (3)'));
        t.check(hasEmptyAction, 'non-empty Trash menu must offer Empty Trash (3)');
        trashIcon._menu.close();
        await t.until(() => !trashIcon._menu.isOpen, 'Trash menu to close');

        trashInfo.item_count = 0;
        trashInfo.empty = true;
        trashIcon.popupMenu();
        await t.until(() => trashIcon._menu?.isOpen, 'empty Trash menu to open');
        const stillHasEmpty = trashIcon._menu._getMenuItems().some(
            item => item.label?.text?.includes('Empty Trash'));
        t.equal(stillHasEmpty, false, 'empty Trash menu must not offer Empty Trash');
        trashIcon._menu.close();
        await t.until(() => !trashIcon._menu.isOpen, 'empty Trash menu to close');

        // Remove the icon while Shell still has its menu in the layout.
        t.settings.set_boolean('show-trash', false);
        await t.until(() => !findTrash(), 'Trash icon to go when show-trash is false');
        t.settings.set_boolean('show-trash', true);
        await t.until(findTrash, 'Trash icon to return when show-trash is true');

        // --- Stand-in mounted volume: appears, reacts, and goes ---
        const fakeMount = new FakeMount('Stand-in USB', 'file:///tmp', () => {
            fakeVolume._mount = null;
            fakeMount.emit('unmounted');
            fakeVolume.emit('changed');
        });
        fakeVolume = new FakeVolume('Stand-in USB', fakeMount);

        const findVolume = () => t.dock.dash.getAppIcons()
            .find(i => i.app.appInfo?.volume === fakeVolume) ?? null;

        t.manager.removables._onVolumeAdded(fakeVolume);
        const volIcon = await t.until(findVolume, 'stand-in mounted volume to appear on dock');
        t.equal(volIcon.app.get_name(), 'Stand-in USB', 'volume icon name');

        // Clicking the mounted volume launches its URI through a stand-in handler.
        const volUris = [];
        volIcon.app.appInfo._handlerApp = {
            launch_uris(uris) {
                volUris.push(...uris);
                return true;
            },
        };
        await t.click(...t.middle(volIcon));
        await t.until(() => volUris.includes('file:///tmp'),
            'volume click to launch mount URI');

        // Context menu offers Unmount; triggering it invokes our stand-in unmount
        // and removes the unmounted volume icon from the dock.
        volIcon.popupMenu();
        await t.until(() => volIcon._menu?.isOpen, 'volume context menu to open');
        const unmountItem = volIcon._menu._getMenuItems().find(
            item => item.label?.text === 'Unmount');
        t.check(Boolean(unmountItem), 'mounted volume menu must offer Unmount');
        await t.until(() => unmountItem.mapped && unmountItem.get_transformed_size()[0] > 10 &&
            unmountItem.get_transformed_position()[0] > 0, 'Unmount item allocated');
        await t.click(...t.middle(unmountItem));

        await t.until(() => fakeMount.unmountCalls === 1,
            'stand-in unmount to be called');
        // FORCE is a lazy unmount: the disk leaves the file tree while a program still writes to it.
        t.equal(fakeMount.unmountFlags, Gio.MountUnmountFlags.NONE, 'unmounting never forces');
        await t.until(() => !findVolume(),
            'unmounted volume icon to leave the dock');
    } finally {
        if (fakeVolume)
            t.manager?.removables?._onVolumeRemoved(fakeVolume);
    }
}
