// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {Atk, Clutter, Pango, Shell, St} from './dependencies/gi.js';
import {Main, PopupMenu} from './dependencies/shell/ui.js';
import {SystemActions} from './dependencies/shell/misc.js';

import {getGridPosition, moveSelection, trailingCellCount} from './appLauncherModel.js';
import {fitHome, homeApps} from './launcherHome.js';
import {actionResults, LauncherProviders} from './launcherProviders.js';
import {rankResults} from './launcherSearch.js';
import * as PopupMenuUtils from './popupMenuUtils.js';

const ROW_ICON = 34;

export function createResultButton(launcher) {
    const button = new St.Button({
        can_focus: true,
        reactive: true,
        button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
    });
    button.activate = () => launcher._runSystemAction(button._result.activate);
    button.popupMenu = () => {
        if (!button._menu) {
            const menu = new PopupMenu.PopupMenu(button, 0.5, launcher._arrowSide);
            button._menu = menu;
            const manager = new PopupMenu.PopupMenuManager(button);
            Main.uiGroup.add_child(menu.actor);
            menu.actor.hide();
            manager.addMenu(menu);
            menu.connect('open-state-changed', (_menu, open) =>
                launcher.onIconMenuStateChanged(button, open));
            button.connect('destroy', () => {
                manager.removeMenu(menu);
                menu.destroy();
            });
        }
        button._menu.removeAll();
        button._menu.addAction(button.accessible_name, () => button.activate());
        PopupMenuUtils.open(button._menu);
        return true;
    };
    button.connect('popup-menu', () => button.popupMenu());
    button.connect('clicked', (_actor, which) => {
        if (which === Clutter.BUTTON_SECONDARY)
            button.popupMenu();
        else
            button.activate();
    });
    return button;
}

// The button remains the actual Shell AppIcon so drag sources, running dots,
// badge anchors and the application menu survive a change of presentation.
function buildContent(button) {
    const icon = button._iconContainer ?? new St.Bin();
    button.set_child(null);
    icon.set({x_expand: false, y_expand: false, y_align: Clutter.ActorAlign.CENTER});
    const box = new St.BoxLayout({x_expand: true});
    if (!button._iconContainer)
        icon.add_style_class_name('xdock-launcher-provider-icon');
    const text = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    const name = new St.Label();
    name.clutter_text.set({
        line_wrap_mode: Pango.WrapMode.WORD_CHAR,
        ellipsize: Pango.EllipsizeMode.END,
    });
    text.add_child(name);
    box.add_child(icon);
    box.add_child(text);
    button.set_child(box);
    button._content = {box, text, name, icon};
}

function present(button, entry, strings, list, dimensions) {
    if (!button._content)
        buildContent(button);
    const {box, icon, text, name} = button._content;
    const kind = strings[entry.kind ?? 'app'];
    const rtl = button.get_text_direction() === Clutter.TextDirection.RTL;
    if (button._list !== list || button._rtl !== rtl) {
        button._rtl = rtl;
        button._list = list;
        button.style_class = list ? 'xdock-app-grid-launcher-result' : 'xdock-app-grid-launcher-item';
        button.accessible_role = list ? Atk.Role.LIST_ITEM : Atk.Role.PUSH_BUTTON;
        box.orientation = list ? Clutter.Orientation.HORIZONTAL : Clutter.Orientation.VERTICAL;
        icon.x_align = list ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER;
        const align = rtl ? Pango.Alignment.RIGHT : Pango.Alignment.LEFT;
        name.clutter_text.set({
            line_wrap: !list,
            single_line_mode: list,
            line_alignment: list ? align : Pango.Alignment.CENTER,
        });
        if (list && !button._kind) {
            button._kind = new St.Label({style_class: 'xdock-launcher-kind', text: kind});
            text.add_child(button._kind);
            button._enter = new St.Label({
                style_class: 'xdock-launcher-enter',
                text: entry.kind === 'calculator' ? strings.copy : strings.enter,
                y_align: Clutter.ActorAlign.CENTER,
                opacity: 0,
            });
            box.add_child(button._enter);
        }
        if (button._kind) {
            button._kind.clutter_text.line_alignment = align;
            button._kind.visible = list;
            button._enter.visible = list;
        }
    }
    if (button._result !== entry && !entry.app)
        icon.child = entry.createIcon(entry.kind === 'action' ? 20 : ROW_ICON);
    button._result = entry;
    if (name.text !== entry.name)
        name.text = entry.name;
    const label = list ? `${entry.name}, ${kind}` : entry.name;
    if (button.accessible_name !== label)
        button.accessible_name = label;
    button.setIconSize?.(list ? ROW_ICON : dimensions.iconSize);
    const height = list ? -1 : dimensions.tile;
    const caption = list ? -1 : dimensions.caption;
    if (button._tileHeight !== height || button._captionHeight !== caption) {
        button.set_height(height);
        name.set_height(caption);
        button._tileHeight = height;
        button._captionHeight = caption;
    }
}

export function selectResult(button, selected) {
    if (!button)
        return;
    if (selected) {
        button.add_style_class_name('selected');
        button.add_accessible_state(Atk.StateType.SELECTED);
    } else {
        button.remove_style_class_name('selected');
        button.remove_accessible_state(Atk.StateType.SELECTED);
    }
    if (button._enter)
        button._enter.opacity = selected ? 255 : 0;
}

export class LauncherResults {
    constructor(launcher, strings) {
        this._launcher = launcher;
        this._strings = strings;
        this._headings = new Map();
        this.providers = new LauncherProviders();
    }

    cancel() {
        this.providers.cancel();
        this._query = null;
        this._append = false;
        this._remote = [];
        this._actions = [];
    }

    // The headings that are not in the grid have no parent to go with.
    destroy() {
        this.cancel();
        this._headings.forEach(heading => heading.destroy());
        this._headings.clear();
    }

    _search(query, apps) {
        if (this._query !== query) {
            this.cancel();
            this._query = query;
            this.moved = false;
            this._actions = actionResults(SystemActions.getDefault(), query);
            this.providers.search(query, entries => {
                const launcher = this._launcher;
                if (!launcher.isOpen || launcher._entry.get_text() !== query)
                    return;
                this._remote.push(...entries);
                this._append = this.moved;
                launcher._requestCatalogRender();
            });
        }
        const items = [...apps, ...this._actions, ...this._remote];
        if (this._append) {
            // Keep every existing slot stable, including previously arrived pages.
            const byId = new Map(items.map(item => [item.id, item]));
            const ordered = [];
            for (const button of this._launcher._visibleButtons) {
                const {id} = button._result;
                if (byId.has(id)) {
                    ordered.push(byId.get(id));
                    byId.delete(id);
                }
            }
            return ordered.concat([...byId.values()]);
        }
        return rankResults(items, query);
    }

    _heading(key, row, height) {
        const launcher = this._launcher;
        let heading = this._headings.get(key);
        if (!heading) {
            heading = new St.Label({
                style_class: 'xdock-launcher-heading',
                accessible_role: Atk.Role.HEADING,
                text: this._strings[key],
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._headings.set(key, heading);
        }
        heading.clutter_text.line_alignment = launcher._rtl ? Pango.Alignment.RIGHT : Pango.Alignment.LEFT;
        heading.set_height(height);
        this._place(heading, 0, row, launcher._columns);
    }

    _place(actor, column, row, span = 1) {
        const grid = this._launcher._grid;
        const layout = grid.layout_manager;
        if (!actor.get_parent()) {
            layout.attach(actor, column, row, span, 1);
            return;
        }
        const cell = layout.get_child_meta(grid, actor);
        if (cell.left_attach !== column)
            cell.left_attach = column;
        if (cell.top_attach !== row)
            cell.top_attach = row;
        if (cell.width !== span)
            cell.width = span;
    }

    move(index, direction) {
        const {_visibleButtons: buttons, _rtl: rtl} = this._launcher;
        const split = this._split;
        if (!split || direction === 'home' || direction === 'end')
            return moveSelection(index, buttons.length, this.columns, direction, rtl);
        if (index < split) {
            const next = moveSelection(index, split, this.columns, direction, rtl);
            const lastRow = Math.floor((split - 1) / this.columns);
            if (direction === 'down' && Math.floor(index / this.columns) === lastRow)
                return Math.min(buttons.length - 1, split + index % this.columns);
            return next;
        }
        const next = moveSelection(index - split, buttons.length - split, this.columns, direction, rtl);
        if (next < 0)
            return Math.min(split - 1, Math.floor((split - 1) / this.columns) * this.columns + index - split);
        return split + next;
    }

    render(query, resetSelection) {
        const launcher = this._launcher;
        const {_columns: columns, _iconSize: size, _textScale: scale, _grid: grid} = launcher;
        const rtl = grid.get_text_direction() === Clutter.TextDirection.RTL;
        const list = !!query.trim();
        const home = !list && !launcher._activeDrawerId;
        this.columns = list ? 1 : columns;
        let items;
        let dimensions;
        if (!list) {
            this.cancel();
            this.providers.forget();
        }
        if (home) {
            if (!this._home || resetSelection) {
                this._home = homeApps(launcher._catalog, launcher._appFavorites.getFavorites(),
                    launcher._appSystem.get_running(), Shell.AppUsage.get_default().get_most_used());
            }
            dimensions = fitHome(this._home, columns, launcher._gridHeight, size, scale);
            ({items} = dimensions);
        } else {
            this._home = null;
            const apps = launcher._resultsForQuery(query).items;
            items = list ? this._search(query, apps) : apps;
            const caption = Math.ceil(36 * scale);
            dimensions = {tile: size + caption + 12, caption, iconSize: size};
        }
        const {pinned = 0, recent = 0} = dimensions;
        this._split = recent ? pinned : 0;
        const previous = launcher._visibleButtons;
        const changed = launcher._layoutDirty || launcher._rtl !== rtl ||
            this._list !== list || this._pinned !== pinned || this._recent !== recent ||
            items.length !== previous.length || items.some((entry, i) => entry !== previous[i]._result);
        if (!changed)
            return items.length;

        launcher._rtl = rtl;
        launcher._layoutDirty = false;
        this._list = list;
        this._pinned = pinned;
        this._recent = recent;
        launcher._hideHoverLabel({animate: false});
        selectResult(previous[launcher._styledSelectionIndex], false);
        launcher._styledSelectionIndex = -1;
        const ids = new Set(items.map(entry => entry.id));
        for (const button of previous) {
            if (!ids.has(button._result.id))
                grid.remove_child(button);
        }
        for (const [key, actor] of this._headings) {
            if (!dimensions[key] && actor.get_parent())
                grid.remove_child(actor);
        }
        if (pinned)
            this._heading('pinned', 0, dimensions.heading);
        const recentRow = pinned ? 1 + Math.ceil(pinned / columns) : 0;
        if (recent)
            this._heading('recent', recentRow, dimensions.heading);
        launcher._visibleButtons = items.map((entry, index) => {
            const button = launcher._getAppButton(entry);
            present(button, entry, this._strings, list, dimensions);
            const lower = recent && index >= pinned;
            const start = lower ? recentRow + 1 : Number(!!pinned);
            const {column, row} = getGridPosition(lower ? index - pinned : index, this.columns, rtl);
            this._place(button, column, row + start);
            return button;
        });
        const fillers = launcher._gridFillers;
        const count = home ? 0 : trailingCellCount(items.length, this.columns);
        while (fillers.length > count)
            fillers.pop().destroy();
        for (let i = 0; i < count; i++) {
            fillers[i] ??= new Clutter.Actor({x_expand: true});
            const {column, row} = getGridPosition(items.length + i, this.columns, rtl);
            this._place(fillers[i], column, row);
        }
        launcher._trimButtonPool(ids);
        return items.length;
    }
}
