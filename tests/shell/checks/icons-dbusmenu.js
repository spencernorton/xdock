// DBusMenuUtils ornaments on GNOME Shell 50 and 51: check marks, radio marks,
// indeterminate state and regular items must work without _ornamentLabel.
import Atk from 'gi://Atk';
import GLib from 'gi://GLib';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

function makeMockDbusmenuItem(initialProps = {}) {
    const props = Object.assign({
        type: 'standard',
        label: 'Item',
        visible: true,
        enabled: true,
        'toggle-type': null,
        'toggle-state': -1,
    }, initialProps);
    const handlers = new Map();
    let nextId = 1;

    return {
        property_get(name) {
            return props[name] ?? null;
        },
        property_get_bool(name) {
            return Boolean(props[name]);
        },
        property_get_int(name) {
            return props[name] ?? -1;
        },
        property_get_byte_array() {
            return [];
        },
        get_children() {
            return [];
        },
        connect(signal, cb) {
            const id = nextId++;
            handlers.set(id, {signal, cb});
            return id;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        handle_event() {},
        setProp(name, value) {
            props[name] = value;
            let variant = null;
            if (typeof value === 'number')
                variant = new GLib.Variant('i', value);
            else if (typeof value === 'boolean')
                variant = new GLib.Variant('b', value);
            else if (value !== null)
                variant = new GLib.Variant('s', String(value));
            for (const {signal, cb} of handlers.values()) {
                if (signal === 'property-changed')
                    cb(this, name, variant);
            }
        },
    };
}

export async function run(t) {
    const DBusMenuUtils = await t.load('dbusmenuUtils.js');

    // Regular item (toggle-state -1 / UNKNOWN, no toggle-type) must not crash.
    const plain = DBusMenuUtils.makePopupMenuItem(makeMockDbusmenuItem({label: 'Plain'}), false);
    t.equal(plain._ornament, PopupMenu.Ornament.HIDDEN, 'plain item uses HIDDEN ornament');
    t.equal(plain._ornamentIcon.visible, false, 'plain item hides ornament icon');
    plain.destroy();

    // Check item: checked, unchecked, and indeterminate transitions.
    const checkSource = makeMockDbusmenuItem({
        label: 'Check',
        'toggle-type': 'checkmark',
        'toggle-state': 1,
    });
    const checkItem = DBusMenuUtils.makePopupMenuItem(checkSource, false);
    t.equal(checkItem.accessible_role, Atk.Role.CHECK_MENU_ITEM, 'check role');
    t.equal(checkItem._ornament, PopupMenu.Ornament.CHECK, 'checked uses CHECK ornament');
    t.equal(checkItem._ornamentIcon.icon_name, 'ornament-check-symbolic', 'check icon shown');
    t.equal(checkItem._ornamentIcon.visible, true, 'check ornament visible');
    t.check(checkItem.has_style_pseudo_class('checked'), 'checked pseudo-class set');

    checkSource.setProp('toggle-state', 0);
    t.equal(checkItem._ornament, PopupMenu.Ornament.NONE, 'unchecked check uses NONE ornament');
    t.check(!checkItem._ornamentIcon.icon_name, 'unchecked check clears icon');
    t.check(!checkItem.has_style_pseudo_class('checked'), 'unchecked clears checked pseudo-class');

    checkSource.setProp('toggle-state', -1);
    t.check(checkItem.get_accessible().ref_state_set().contains_state(Atk.StateType.INDETERMINATE),
        'unknown check sets INDETERMINATE state');
    t.check(Boolean(checkItem._ornamentIcon.icon_name), 'indeterminate check shows mixed icon');

    checkSource.setProp('toggle-state', 0);
    t.check(!checkItem.get_accessible().ref_state_set().contains_state(Atk.StateType.INDETERMINATE),
        'leaving indeterminate clears INDETERMINATE state');
    t.check(!checkItem._ornamentIcon.icon_name,
        'leaving indeterminate to unchecked must clear mixed icon');
    checkItem.destroy();

    // Radio item: checked and unchecked.
    const radioSource = makeMockDbusmenuItem({
        label: 'Radio',
        'toggle-type': 'radio',
        'toggle-state': 1,
    });
    const radioItem = DBusMenuUtils.makePopupMenuItem(radioSource, false);
    t.equal(radioItem.accessible_role, Atk.Role.RADIO_MENU_ITEM, 'radio role');
    t.equal(radioItem._ornament, PopupMenu.Ornament.DOT, 'checked radio uses DOT ornament');
    t.equal(radioItem._ornamentIcon.icon_name, 'ornament-dot-checked-symbolic', 'radio checked icon');
    t.equal(radioItem._ornamentIcon.visible, true, 'radio ornament visible');

    radioSource.setProp('toggle-state', 0);
    t.equal(radioItem._ornament, PopupMenu.Ornament.NO_DOT, 'unchecked radio uses NO_DOT ornament');
    t.equal(radioItem._ornamentIcon.icon_name, 'ornament-dot-unchecked-symbolic', 'radio unchecked icon');
    t.equal(radioItem._ornamentIcon.visible, true, 'unchecked radio ornament visible');
    radioItem.destroy();

    // Let Shell's post-startup idle handlers settle before session teardown.
    await t.wait(250);
}
