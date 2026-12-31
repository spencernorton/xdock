// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as __,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    HIDE_MODE_SETTINGS,
    readHideMode,
    readShowOn,
    showOnSettings,
} from './prefs-mappings.js';

const MIN_MAGNIFIED_SCALE = 1.1;
const SCROLL_ACTIONS = ['change-volume', 'cycle-windows', 'do-nothing'];

export default class DockPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._settings = this.getSettings('org.gnome.shell.extensions.xdock');
        this._rtl = Gtk.Widget.get_default_direction() === Gtk.TextDirection.RTL;

        const page = new Adw.PreferencesPage();
        const addGroup = rows => {
            const group = new Adw.PreferencesGroup();
            rows.forEach(row => group.add(row));
            page.add(group);
        };
        addGroup([
            this._sizeRow(),
            this._magnificationRow(),
            this._opacityRow(),
        ]);
        addGroup([
            this._positionRow(),
            this._showOnRow(),
            this._comboRow(__('Hide Automatically'),
                [__('Never'), __('When a Window Overlaps'), __('Always')],
                ['dock-fixed', 'autohide', 'intellihide'],
                readHideMode,
                selected => HIDE_MODE_SETTINGS[selected]),
        ]);
        addGroup([
            this._comboRow(__('Apps Button'),
                [__('Start'), __('End'), __('Off')],
                ['show-show-apps-button', 'show-apps-at-top'],
                (shown, atTop) => shown ? Number(!atTop) : 2,
                selected => selected === 2
                    ? {'show-show-apps-button': false}
                    : {'show-show-apps-button': true, 'show-apps-at-top': selected === 0}),
            this._comboRow(__('Apps Button Opens'),
                [__('Launcher'), __('Overview')],
                ['show-apps-action'],
                action => ['launcher', 'overview'].indexOf(action),
                selected => ({'show-apps-action': ['launcher', 'overview'][selected]})),
            this._comboRow(__('Scrolling over an Icon'),
                [__('Changes Its Volume'), __('Switches Its Windows'), __('Does Nothing')],
                ['scroll-action'],
                action => SCROLL_ACTIONS.indexOf(action),
                selected => ({'scroll-action': SCROLL_ACTIONS[selected]})),
            this._switchRow(__('Trash'), 'show-trash'),
            this._switchRow(__('Disks and Drives'), 'show-mounts'),
            this._switchRow(__('Notification Badges'), 'show-icons-emblems'),
        ]);
        window.add(page);
    }

    // Settings written together reach the dock as one change.
    _write(values) {
        const settings = new Gio.Settings({settings_schema: this._settings.settings_schema});
        settings.delay();
        for (const [key, value] of Object.entries(values)) {
            const type = settings.get_value(key).get_type_string();
            settings.set_value(key, new GLib.Variant(type, value));
        }
        settings.apply();
    }

    // Keeps a property in step with settings that do not map to it one to one.
    // Returns a function that reads them again.
    _bindKeys(keys, object, property, read, write) {
        let reading = false;
        const update = () => {
            reading = true;
            object[property] = read(...keys.map(key => this._settings.get_value(key).unpack()));
            reading = false;
        };
        keys.forEach(key => this._settings.connect(`changed::${key}`, update));
        object.connect(`notify::${property}`, () => {
            const values = reading ? null : write(object[property]);
            if (values)
                this._write(values);
        });
        update();
        return update;
    }

    _switchRow(title, key) {
        const row = new Adw.SwitchRow({title});
        this._settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _comboRow(title, labels, keys, read, write) {
        const row = new Adw.ComboRow({title, model: Gtk.StringList.new(labels)});
        this._bindKeys(keys, row, 'selected', read, write);
        return row;
    }

    _scaleRow(title, {lower, upper, step, digits}) {
        const scale = new Gtk.Scale({
            adjustment: new Gtk.Adjustment({
                lower, upper, step_increment: step, page_increment: step * 4,
            }),
            digits,
            draw_value: true,
            hexpand: true,
            valign: Gtk.Align.CENTER,
            // Not flipped on its own for right-to-left languages.
            value_pos: this._rtl ? Gtk.PositionType.LEFT : Gtk.PositionType.RIGHT,
        });
        const row = new Adw.ActionRow({title});
        row.add_suffix(scale);
        return {row, scale};
    }

    _sizeRow() {
        const {row, scale} = this._scaleRow(__('Size'),
            {lower: 24, upper: 96, step: 1, digits: 0});
        this._settings.bind('dash-max-icon-size', scale.adjustment, 'value',
            Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _magnificationRow() {
        const {row, scale} = this._scaleRow(__('Magnification'),
            {lower: 1, upper: 2, step: 0.1, digits: 1});
        scale.draw_value = false;
        scale.add_mark(1, Gtk.PositionType.BOTTOM, __('Off'));
        scale.add_mark(2, Gtk.PositionType.BOTTOM, __('Large'));
        this._bindKeys(['magnify-icons', 'magnify-max-scale'], scale.adjustment, 'value',
            (enabled, maxScale) => enabled ? maxScale : 1,
            value => value < MIN_MAGNIFIED_SCALE - 0.05
                ? {'magnify-icons': false}
                : {'magnify-icons': true, 'magnify-max-scale': Math.max(value, MIN_MAGNIFIED_SCALE)});
        return row;
    }

    _opacityRow() {
        const {row, scale} = this._scaleRow(__('Background Opacity'),
            {lower: 0, upper: 1, step: 0.01, digits: 2});
        row.subtitle = __('When off, the theme decides');
        scale.set_format_value_func((_scale, value) => `${Math.round(value * 100)}%`);
        this._settings.bind('background-opacity', scale.adjustment, 'value',
            Gio.SettingsBindFlags.DEFAULT);

        const fixed = new Gtk.Switch({valign: Gtk.Align.CENTER});
        this._bindKeys(['transparency-mode'], fixed, 'active',
            mode => mode === 'FIXED',
            active => ({'transparency-mode': active ? 'FIXED' : 'DEFAULT'}));
        fixed.bind_property('active', scale, 'sensitive', GObject.BindingFlags.SYNC_CREATE);
        row.add_suffix(fixed);
        row.activatable_widget = fixed;
        return row;
    }

    _positionRow() {
        // In right-to-left languages the dock swaps left and right.
        const values = this._rtl ? ['RIGHT', 'BOTTOM', 'LEFT', 'TOP'] : ['LEFT', 'BOTTOM', 'RIGHT', 'TOP'];
        const model = Gtk.StringList.new([__('Left'), __('Bottom'), __('Right')]);
        const row = new Adw.ComboRow({title: __('Position on Screen'), model});
        this._bindKeys(['dock-position'], row, 'selected', position => {
            // Top is offered only while it is the value.
            model.splice(3, model.get_n_items() - 3, position === 'TOP' ? [__('Top')] : []);
            return values.indexOf(position);
        }, selected => ({'dock-position': values[selected]}));
        return row;
    }

    _showOnRow() {
        const monitors = Gdk.Display.get_default().get_monitors();
        const model = Gtk.StringList.new([__('Primary Display'), __('All Displays')]);
        const row = new Adw.ComboRow({title: __('Show On'), model});
        let connectors = [];
        const update = this._bindKeys(
            ['multi-monitor', 'preferred-monitor', 'preferred-monitor-by-connector'],
            row, 'selected',
            (multiMonitor, preferredMonitor, connector) => {
                const displays = [...monitors].filter(monitor => monitor.connector);
                connectors = displays.map(monitor => monitor.connector);
                const labels = displays.map(monitor =>
                    `${monitor.description ?? monitor.model ?? ''} - ${monitor.connector}`);
                // An old setting may name a display by its number: offered while it is the value.
                if (!multiMonitor && preferredMonitor > 0)
                    labels.push(`${__('Display')} ${preferredMonitor + 1}`);
                model.splice(2, model.get_n_items() - 2, labels);
                return readShowOn(connectors, multiMonitor, preferredMonitor, connector);
            },
            selected => showOnSettings(connectors, selected));
        // A display that was just connected gets its name a little later.
        const watchNames = () => [...monitors].filter(monitor => !monitor.connector).forEach(
            monitor => monitor.connect('notify::connector', update));
        const changedId = monitors.connect('items-changed', () => {
            watchNames();
            update();
        });
        row.connect('destroy', () => monitors.disconnect(changedId));
        return row;
    }
}
