# The interface for other add-ons

Another extension can ask XDock where its docks are, hear when that changes,
and bring a hidden dock in. No module of XDock has to be imported:

```js
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const docks = Main.extensionManager
    .lookup('xdock@spencercnorton.github.io')?.stateObj?.docks;
```

`docks` is there as long as XDock is loaded, and stays the same object while
XDock is switched off and on, as on every screen lock. While XDock is off the
list is empty. Everything else inside XDock, the private fields of the actors
included, can change with any release.

| Member | Meaning |
|---|---|
| `docks.version` | `1`. Additions do not raise it |
| `docks.list()` | One entry for each dock, the main dock first. A new frozen array of frozen objects on each call |
| `docks.get(monitorIndex)` | The entry for that monitor, or `null` |
| `docks.show(monitorIndex)` | Brings in a hidden dock. Returns `false` if there is none on that monitor, or if it is already shown |
| `docks.connect('changed', callback)` | Calls `callback(docks)` after any entry changed. Returns an id |
| `docks.disconnect(id)` | Ends that |

## An entry

| Field | Meaning |
|---|---|
| `monitor` | Index in `Main.layoutManager.monitors` |
| `side` | The `St.Side` the dock is on |
| `x`, `y`, `width`, `height` | The dock's strip in stage coordinates: where it is when fully shown and not magnified, including its distance from the screen edge |
| `shown` | Whether it is shown or sliding in |
| `hides` | `'never'`, `'overlap'` (when a window needs the place) or `'always'` |
| `actor` | The actor with the whole dock in it, only to clone it or to read its painted opacity |

A dock that has not been on screen yet, because it was made behind a
full-screen window, has a strip without a size.

## Changes

`changed` comes at most once for each frame, and never because of
magnification. It also comes when docks come or go: with the monitors, with
the screen lock, or with XDock itself. Read `docks.list()` again in the
callback instead of keeping entries.

## Showing a dock

`show()` works in every hiding mode and also over a full-screen window,
whatever the dock's own setting for full screen. The dock then leaves by its
own rules, at the latest when the pointer has left it. With the pointer
somewhere else from the start, it leaves with the next movement of the pointer.

```js
const id = docks.connect('changed', () => {
    const dock = docks.get(Main.layoutManager.primaryIndex);
    label.visible = dock?.shown ?? false;
});
docks.show(Main.layoutManager.primaryIndex);
// When the add-on is disabled:
docks.disconnect(id);
```
