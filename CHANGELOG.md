# Changelog

All notable changes to XDock are documented here.

## 3.0.0 — 2027-01-01

A new launcher, volume on the icons, and a smaller, sturdier dock. The number goes up by one because some options are gone; they are listed below.

- As you move along the dock, each magnified icon now updates just once per frame.
- The launcher opens on Home, with your pinned and your recent apps, and shows the name under every icon.
- A key of your choice opens and closes the launcher, on the monitor under the pointer. It is off until you set one, in Settings under Keyboard, View and Customize Shortcuts, where the package lists it.
- Hold Super for half a second and the icons show their numbers. Letting go hides them, and the overview stays closed.
- Scrolling over an icon changes the volume of that app and shows the new level. Sideways and stray scrolling do nothing, and neither does an app without sound. With the keyboard on an icon, plus and minus do the same. It can cycle through the windows of the app instead, or do nothing.
- An app that keeps running without a window has a small, faint dot, and its menu can stop it.
- Search finds the app you mean first. It uses GNOME's own search, then puts names before keywords, and forgives typing mistakes. It also finds actions such as Lock Screen, pages of Settings, and the answer to a sum. Apps never wait for those, and a late answer never changes what Enter opens.
- Typing always reaches the search field, New Window closes the launcher, and an app that cannot open a second window no longer offers it.
- Super and a number starts the app you see at that place, on the dock under the pointer. GNOME Shell has shortcuts with the same keys, and until now either one could answer.
- A dock that cannot be built is tried again a second later instead of staying away until something else changes. That also covers a fault late in its start, and an old dock that cannot be taken down no longer stays on the screen beside the new one.
- A GNOME update that breaks one part of XDock turns off that part alone, such as the launcher, the counters or the blur. The dock and its icons keep working, and the log names what is missing.
- The dock stays when monitors are plugged in or taken away, or change their size or scale. It moves to its new place at once, where it used to be built anew each time.
- Unmounting or ejecting a disk from the dock no longer forces it. A disk that a program still uses stays, and GNOME Shell names the program. Until now the disk went out of sight while the program could still be writing to it.
- Locking the screen no longer leaves the previous dock behind in memory.
- One setting decides how the dock hides. Two switches that were both off used to hide it for good.
- XDock switches Ubuntu's own dock off, once, when it first starts beside it, and on again when you switch XDock off. If both run because you want them to, neither squeezes the other.
- "Isolate workspaces" works.
- A dock that never hides comes back whole when it was stopped halfway, and full-screen windows go straight to the screen again as soon as one covers it.
- Escape in the launcher ends the innermost thing first: a menu, a drawer that is being named, then the launcher itself.
- Counters, progress bars and quick actions stay when an app closes one of its connections. A counter goes when its app has gone. Do Not Disturb hides counters, holds requests for attention back until it ends, and keeps progress and quick actions.
- Screen readers hear the unread count, the progress and the number key of an app.
- The arrow keys move along the dock on GNOME 51 too.
- The hidden close button of a window preview no longer reacts to a click.
- Other extensions can ask where the docks are and show one, see `docs/interface.md`.
- Turning the dock off no longer undoes a change that another extension made to the same GNOME Shell function while the dock was on.
- Keep the Apps launcher smooth while resizing: coalesce pointer motion to one layout pass per frame, size the results container without re-cascading styles across app tiles, and reflow grid columns in place without detaching buttons.
- Fewer options, chosen by what people use. These are gone: every look of the running mark except the theme's own and the dot, the backlit and glossy icons, the switch to the built-in theme, straight corners, the panel that spans the whole edge, an opacity that changes with the windows nearby, separate actions for a click with Shift, scrolling to change the workspace, and the spread of an app's windows on click. Settings that stay keep their values.
- The preferences window is one short page. On NorviOS the Dock page in Settings has the everyday ones.
- About 5,000 lines of old code are gone, and the stylesheet is 15 KB instead of 85.
- The package recommends `norvi-archive-keyring`, names NorviTech as its maintainer and links the repository under its current address.

## 2.9.0 — 2026-12-12

- Share pending handler lookups when opening Trash or mounted locations. Keep paths, volume labels and provider messages out of location lookup diagnostics.
- Stop tracking Overview frames when the dock is disabled and preserve existing workspace styles and icon opacity during zooms.
- Keep launcher buttons when pinning or unpinning apps. Editing a search now starts at the first visible result. Resizing the launcher lets pointer crossings reach their destinations.
- Update open drawers when their names or contents change elsewhere, release removed drawers and protect the folder list if the app grid fails to redraw.
- Smooth the zoom in and out of the overview. The first visible step was a fifth of the whole zoom, because the zoom's clock ran while GNOME built the overview; a late frame now pauses the zoom instead of skipping ahead. Workspace and icon shadows render over the first few frames rather than all in the first one. GNOME's memory clean-up, which can freeze the desktop for a tenth of a second, waits for the zoom to end.

## 2.8.2 — 2026-12-06

- Publish the launcher menu fix from 2.8.1. The 2.8.1 tag was never released: its native Shell check collided with GNOME Shell's 20-second deferred overview redisplay, and the result menu check now runs after the suite's idle-frame checks.

## 2.8.1 — 2026-12-06

- Fix a result's right-click menu in the Applications launcher staying open after choosing an item or clicking elsewhere. Choosing Pin to Dock, or anything else that refreshed the launcher, closed the menu out of order and left every later result menu stuck until a click outside the dock.

## 2.8.0 — 2026-12-05

- Add Edit Icon to application menus on desktops with the native Icons Settings panel.

## 2.7.0 — 2026-12-01

- Replace GNOME Shell's `Dash.Dash` prototype delegation, `St.BoxLayout` strip, and `DragPlaceholderItem` actors in `dash.js` with a self-contained `DockStripLayout` (`Clutter.LayoutManager`) backed by pure ESM core modules (`stripSprings.js`, `stripLayout.js`, `stripStore.js`) featuring analytical critically-damped springs, a virtual drag-insertion gap with atomic drop handoff, and a pluggable `SlotProvider` registry.
- Replace CPU-rasterized Cairo running-indicator and progress-bar canvases with pure-GPU Cogl SDF shaders (`appIconIndicators.js`, `indicatorLayout.js`) supporting symmetric fade-in/fade-out, zero focus-switch repaints for non-Metro styles, and deduplicated async dominant-color extraction.
- Modernize tactile icon motion (`iconMotion.js`, `appIcons.js`, `iconDropAnimation.js`): critically-damped hover/press springs, ballistic gravity launch bounce with volume-preserving landing squash and smooth re-click impulse, orientation/DPI-aware drop arcs with race-free drop handoff, refined popup motion on dock icon/show-apps/window-preview menus, lazy number overlays, coalesced per-frame `updateIconGeometry()`, trimmed floating-clone ancestor listeners, deduplicated hover-label positioning, and a clean native GNOME 50/51 `DockShowAppsIcon` with zero `AppDisplay.AppIcon` prototype borrows.
- Move dock slide-in / slide-out (`dockSlider.js`, `dockSlideSpring.js`) onto an analytical critically-damped spring engine with $C^1$ continuous mid-flight reversals, `global.stage` frame-clock binding, dynamic top-panel height tracking, and throttled input-region updates during slides.
- Make `ThemeManager.updateCustomTheme()` single-pass (`<= 1` `set_style()` call), cache `.dummy-opaque`/`.dummy-transparent` CSS measurements per theme generation, replace 10 of 11 full-strip `resetAppIcons()` rebuilds with incremental updates, optimize `Intellihide` window filtering, and fix Clutter 18 scroll/click, barrier-timeout, drag-end hover-restore, `running-indicator-style`, `_rtl`, and `DockManager.destroyed` bugs.
- Decompose `docking.js` (3,189 -> 1,844 LOC) into focused `dockTriggers.js` (event-driven post-trigger leave tracking with zero 250 ms polling and live `show-delay` updates), `overviewIntegration.js` (zero per-frame property-injection allocation during overview layout), and `dockExtras.js`.
- Fix the drag-and-drop spacing and magnification glitch when dragging or cancelling an app from the Applications launcher onto a magnifying dock, with native Shell regression coverage.
- Prepare the Applications launcher in the background a few seconds after login, so its first open is as fast as a reopen.
- Recommend `gnome-rounded-blur` 2.2.0 or newer. Its pooled blur targets keep magnification cheap behind a blurred dock, which now resizes its background on more frames.

## 2.6.0 — 2026-11-28

- Add opt-in live pill glass finish (`dock-glass-mode = 'live'`) using pure-Cogl hollow 3-layer analytic SDF shadows, subtle bevel rim highlight, dark outer contour, continuous squircle corners with `gnome-rounded-blur`, and autohide GPU target release, while keeping `0` idle frames.

## 2.5.0 — 2026-11-27

- Eliminate idle polling overhead, stop triggering file-manager auto-start on login, and show a live Trash item count badge matching notification badges.
- Show matching notification badges on the dock and Apps launcher, with a flip animation for count changes, Frosted Tint and Accent Fill styles in appearance settings, Mailbox unread totals, and matching Trash item counts.
- Ease dragged apps into their dock slots and shrink them into the launcher drawer that receives them, with instant drops when reduced motion is enabled.
- Keep app highlights clear of the scrollbar in the application launcher.

## 2.4.0 — 2026-11-26

- Keep one dock when GNOME Shell reloads several extensions at once, and respect the user's choice to disable the dock during a reload.

- Keep the application launcher still while it is open and while it closes: the dock holds its magnification until the launcher has faded out, so the launcher no longer slides or shakes as the dock eases back.
- Show every app in the launcher's All Apps view and searches, without the "Showing N of M" line.
- Keep the dock magnified while an icon's menu is open, as the macOS Dock does, even when the pointer leaves the dock; the menu opens above the magnified icon, and the dock eases back to rest once the menu has closed, so the menu does not slide as it fades.
- Leave a removed dock item alone when its pending hover label fires, instead of reaching the destroyed item and logging a critical error.
- Keep the hover label steady over a magnifying icon: it no longer bounces up and down or wobbles sideways, stays centred on the icon and sits on whole pixels.
- Resize the application launcher by dragging its edges. The edge follows the pointer smoothly, the apps reflow into as many columns as fit, the size is kept for the next time it opens and always fits the monitor, Escape abandons a drag, and a double-click on the edge restores the default size.
- Make the application launcher about half its former footprint while keeping readable text and normal-sized app icons.
- Refine native popup easing and continue interrupted open/close animations from their current position.
- Exercise launcher motion, reduced motion and scrolling in the native tests on both supported GNOME Shell versions.

## 2.3.0 — 2026-11-11

- Keep magnified icons moving through fractional positions instead of stepping sideways as their slots resize.
- Keep running-app lights centered beneath their icons during magnification and fit the enlarged row within the dock.
- Capture magnification anchors from the same completed layout when the dock recenters.
- Move floating icons with paint transforms so they can follow the dock within the current frame.
- Add GNOME Shell 51 support and test native interactions on Shell 50 and 51.
- Pace dock magnification with the display and react to pointer movement without polling.
- Ease the dock through running-app changes and restore magnification under a stationary pointer.
- Cut repeated layout work during magnification and keep its motion consistent across refresh rates and dock sizes.
- Reuse drawer rows when the launcher reopens, and release app buttons after the launcher has been closed for three seconds.
- Suspend window overlap tracking in the overview and whenever intelligent hide is off.
- Respect GNOME Shell 51's separate reduced motion preference.
- Fail native acceptance on unexpected compositor exit, including shutdown crashes.
- Test that a pinned app's dock icon redraws when its launcher's icon changes, while the app is running, without a logout.

## 2.2.0 — 2026-10-30

- Keep icons sharp as they magnify by preparing textures for their largest size.
- Scroll the application launcher smoothly with the mouse wheel. Quick turns keep their full distance, and reversing responds immediately.
- Keep touchpad movement direct and respect GNOME's Reduce Animation setting.
- Stop pending scrolling when filtering results, using the scrollbar or keyboard, closing the launcher, or rebuilding its popup.

## 2.1.1 — 2026-10-29

- Stop cancelled trash queries from falling through after dock teardown, ignore
  late results, and close fallback enumerators on cancellation.
- Exercise rapid disable/re-enable with real GIO work in native GNOME CI.

## 2.1.0 — 2026-10-29

- Publish the launcher redraw, drag handoff and optional icon magnification
  improvements from the preview builds below.
- Keep detached dock actors, floating labels and scroll adjustments safe while
  settings rebuild the dock, and ignore D-Bus completions after teardown.
- Require native dock reorder, launcher drops and magnification in the existing
  private GNOME Shell acceptance job, retaining logs on failure.

## 2.1.0~mag1 — 2026-10-14

- Magnify the icons under the pointer, macOS-style: the icon under the pointer grows to twice its size, its neighbours less, and the row widens around the pointer. Off by default; switch it on in the preferences, where the size, reach and response time can also be set.
- Magnified icons, the launch bounce and the attention bounce are painted above the dock, so they rise past its edge instead of being cut off by it.
- The launch bounce is now two hops sized to the icon, and the attention bounce is higher. The running dots stay in the dock.
- An application name rides above its magnified icon and hides when the app is launched.

## 2.0.1~popup1 — 2026-10-10

- Keep launcher blur redraws covering the whole popup when hovering or scrolling, with no continuous redraw while idle.
- Keep invisible redraw helpers out of pointer picking so they cannot intercept dock drops.
- Make launcher-to-dock drag handoff cancel safely and pin applications even when released before the next hover frame.
- Hide floating application names when scrolling or closing the popup, and position each name using its current text size.

## 2.0.0 — 2026-09-30

The first public release, on Dash to Dock at `248d42b`.

- A launcher popup for the Applications button: most-used apps, search as you type, an *All Apps* view, and system actions for Settings, locking, logging out, restarting and powering off. Super+A keeps opening GNOME's app grid.
- Drawers in the launcher's sidebar, stored as GNOME app folders: create, delete (after asking), reorder by dragging, and file apps by dragging them onto a drawer.
- Dock motion: hover lift, press feedback, a hop when an app starts, a bounce for apps that need attention, and a dock slide that reverses from wherever it is. Nothing runs between bounces, so a still screen is not repainted.
- A blur behind the dock where its background is translucent, drawn by XDock itself and rounded to the dock's corners with GNOME Rounded Blur. Without that library the dock is drawn as Dash to Dock draws it, with no blur. The blur is on by default, with a switch in the preferences.
- GNOME Shell 50 only. Dash to Dock also lists 45 to 49; XDock is not tested there, so it does not claim them.
- Preferences rebuilt on libadwaita.
- The UUID is `xdock@spencercnorton.github.io`. The settings schema, `org.gnome.shell.extensions.xdock`, and the gettext domain, `xdock`, are unchanged, so existing settings carry over.
- The About page shows the Dash to Dock logo with the XDock name and Michele Gaio's credit on it.
- Releases carry a zip for `gnome-extensions install` and a Debian package for Ubuntu 26.04, and `make install` installs from a checkout.
