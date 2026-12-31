import assert from 'node:assert/strict';

import {fitHome, homeApps} from '../launcherHome.js';
import {indexApp} from '../launcherSearch.js';

import {
    MAX_DRAWER_NAME_LENGTH,
    MAX_VISIBLE_RESULTS,
    SIDEBAR_WIDTH,
    MIN_RESIZED_COLUMNS,
    computeGridLayout,
    computeHeaderHeight,
    filterCatalog,
    findResizeEdge,
    getGridPosition,
    isUserDrawer,
    moveSelection,
    normalizeSearchText,
    planAdjacentDrawerReorder,
    planLauncherResize,
    resolveDrawerApps,
    trailingCellCount,
    validateDrawerName,
} from '../appLauncherModel.js';

import {
    usesPopupMenuParameterObject,
} from '../popupMenuVersion.js';

function entry(name, metadata = '') {
    return {
        name,
        search: indexApp({name, description: metadata}),
    };
}

assert.equal(normalizeSearchText(['Déjà Vu', '  Editor  ']), 'deja vu editor');

const catalog = [
    entry('Firefox', 'Web Browser Mozilla'),
    entry('Files', 'Nautilus file manager'),
    entry('Visual Studio Code', 'Editor development'),
];

assert.deepEqual(filterCatalog(catalog, 'fire').items.map(item => item.name), ['Firefox']);
assert.deepEqual(filterCatalog(catalog, 'visual editor').items.map(item => item.name),
    ['Visual Studio Code']);
assert.equal(filterCatalog(catalog, 'missing').total, 0);

// Every match is shown: a capped All Apps view hid apps behind a "Showing N of
// M" line. An explicit limit still caps.
assert.equal(MAX_VISIBLE_RESULTS, Infinity);
const largeCatalog = Array.from({length: 300}, (_, i) => entry(`Application ${i}`));
const everything = filterCatalog(largeCatalog, '');
assert.equal(everything.items.length, largeCatalog.length);
assert.equal(everything.truncated, false);
const capped = filterCatalog(largeCatalog, '', 72);
assert.equal(capped.items.length, 72);
assert.equal(capped.total, largeCatalog.length);
assert.equal(capped.truncated, true);

assert.deepEqual(computeGridLayout({
    // Mutter has already converted a 1920x1080 mode at 2x to this logical
    // work area. The launcher must not divide it by resource scale again.
    workAreaWidth: 960,
    workAreaHeight: 540,
    textScale: 1,
}), {
    columns: 6,
    width: 480,
    sidebarWidth: 0,
    gridHeight: 356,
    iconSize: 60,
    cellWidth: 80,
});

// The popup is one size regardless of how many apps are showing. `gridHeight`
// is applied as a height, not a max-height; a layout that still returns
// `maxHeight` is the shrink-to-fit behaviour that made the popup jump on every
// keystroke that changed the result count.
const fixedHeight = computeGridLayout({workAreaWidth: 1920, workAreaHeight: 1080});
assert.equal(fixedHeight.maxHeight, undefined,
    'maxHeight implies the popup resizes with its content');
assert.ok(fixedHeight.gridHeight > 0);
// Nothing in the layout takes a result count, which is what keeps it constant.
assert.equal(computeGridLayout.length, 1);

// The compact surface occupies roughly half the former launcher footprint,
// without shrinking the readable app icons or the desktop's text scale.
const compact = computeGridLayout({
    workAreaWidth: 3840,
    workAreaHeight: 2128,
    sidebarWidth: SIDEBAR_WIDTH,
    chromeHeight: computeHeaderHeight(64) + 40,
});
const surfaceArea = (compact.width + compact.sidebarWidth + 38) *
    (compact.gridHeight + computeHeaderHeight(64) + 40);
const formerArea = (728 + 160 + 38) * 680;
assert.ok(surfaceArea / formerArea >= 0.4 && surfaceArea / formerArea <= 0.55,
    'the preferred launcher content footprint must be about half its former area');
assert.equal(compact.iconSize, 60, 'compacting the panel must not miniaturize its icons');

// Chrome (the header bar, and later the footer) is spent FROM the popup's
// height budget rather than added on top of it, so gaining a bar must not make
// the popup taller. Asserted across screen sizes because the obvious
// implementation -- subtract before the clamp -- is silently a no-op on any
// monitor tall enough for MAX_POPUP_HEIGHT to bind, which is most of them.
for (const [width, height] of [[2560, 1440], [1920, 1030], [1366, 700], [800, 480]]) {
    const bare = computeGridLayout({workAreaWidth: width, workAreaHeight: height});
    const withChrome = computeGridLayout({
        workAreaWidth: width,
        workAreaHeight: height,
        chromeHeight: 56,
    });
    assert.equal(withChrome.gridHeight + 56, bare.gridHeight,
        `chrome must come out of the grid at ${width}x${height}, not add to the popup`);
}

// The header must fit the avatar it contains. Shell's Avatar sizes itself as
// Main.defaultIconSize * scaleFactor, so a literal that fits 64px squashes a
// HiDPI avatar -- measured at scale 1 a 64px avatar in a 56px bar came out
// 64x56.
assert.ok(computeHeaderHeight(64) > 64, 'header must fit a 64px avatar');
assert.ok(computeHeaderHeight(128) > 128, 'header must fit a larger avatar');
// Takes NO scale factor on purpose. These are CSS pixels and St already
// multiplies CSS lengths by the scale factor, so folding scale in here would
// apply it twice and double the bar's height on a HiDPI display.
assert.equal(computeHeaderHeight.length, 1,
    'header height is scale-free: St scales the CSS length itself');
// Nonsense inputs fall back rather than producing a zero-height bar.
assert.ok(computeHeaderHeight(undefined) > 0);
assert.ok(computeHeaderHeight(0) > 0);

// The floor stops a very short work area squeezing the results to nothing; the
// popup is allowed to grow instead, because a launcher with no room for icons
// is worse than a tall one.
const squeezed = computeGridLayout({
    workAreaWidth: 800,
    workAreaHeight: 320,
    chromeHeight: 400,
});
assert.ok(squeezed.gridHeight >= 160,
    'the results area keeps a usable floor no matter how tall the chrome is');

const largeTextLayout = computeGridLayout({
    workAreaWidth: 1366,
    workAreaHeight: 768,
    textScale: 1.8,
});
assert.equal(largeTextLayout.columns, 3);
assert.equal(largeTextLayout.iconSize, 40);
assert.ok(largeTextLayout.width <= 1334);

// Drawers: `translate` separates folders a user made from folders a distro
// ships. On a stock Ubuntu session System/Utilities/YaST/Pardus are all
// translate=true with a .directory name, while user folders are translate=false
// with a plain name. Listing only the latter is what keeps distro folders out
// of the sidebar and unreachable by delete().
assert.equal(isUserDrawer({translate: false, categories: []}), true);
assert.equal(isUserDrawer({translate: true, categories: []}), false);
// Category-driven folders are computed by Shell from desktop-file categories;
// half-supporting them would show or hide the wrong apps.
assert.equal(isUserDrawer({translate: false, categories: ['Utility']}), false);
assert.equal(isUserDrawer({}), false);

// Membership is apps minus exclusions, order preserved, duplicates collapsed.
assert.deepEqual(resolveDrawerApps({apps: ['a.desktop', 'b.desktop']}),
    ['a.desktop', 'b.desktop']);
assert.deepEqual(resolveDrawerApps({
    apps: ['a.desktop', 'b.desktop', 'a.desktop'],
    excludedApps: ['b.desktop'],
}), ['a.desktop']);
assert.deepEqual(resolveDrawerApps({}), []);

// An id can sit in BOTH apps and excluded-apps -- the Shell's app grid leaves
// that state -- and the exclusion wins. DrawerStore.addApp() must therefore
// clear the exclusion rather than returning early on apps.includes() alone,
// which silently left the app hidden after a drop.
assert.deepEqual(resolveDrawerApps({
    apps: ['a.desktop'],
    excludedApps: ['a.desktop'],
}), [], 'exclusion must win while it is present');
assert.deepEqual(resolveDrawerApps({
    apps: ['a.desktop'],
    excludedApps: [],
}), ['a.desktop'], 'clearing the exclusion must reveal the already-filed app');

// Names are compared case-insensitively: "Games" and "games" are
// indistinguishable in the sidebar and would silently create a second folder.
assert.equal(validateDrawerName('  Media  ', ['Games']).name, 'Media');
assert.equal(validateDrawerName('games', ['Games']).reason, 'duplicate');
assert.equal(validateDrawerName('   ', []).reason, 'empty');
assert.equal(validateDrawerName('x'.repeat(MAX_DRAWER_NAME_LENGTH + 1), []).reason,
    'too-long');

// The sidebar shares the popup's width budget; without subtracting it the
// popup overflows the work area on small screens. Use a width where the
// sidebar actually reduces the result columns rather than the preferred cap.
const narrow = {workAreaWidth: 500, workAreaHeight: 540, textScale: 1};
const withSidebar = computeGridLayout({...narrow, sidebarWidth: SIDEBAR_WIDTH});
const withoutSidebar = computeGridLayout(narrow);
assert.ok(withSidebar.width < withoutSidebar.width,
    'sidebar width must come out of the grid budget');
assert.ok(withSidebar.columns < withoutSidebar.columns);
// Total popup width must still fit the work area once the sidebar, popup
// padding and the inter-column gap are added.
assert.ok(withSidebar.width + withSidebar.sidebarWidth + 32 + 6 <=
    narrow.workAreaWidth);
// A sidebar cannot starve the grid below one usable column.
assert.equal(computeGridLayout({...narrow, sidebarWidth: 10000}).columns, 1);

// The old 208px grid floor plus a fixed 160px sidebar overflowed narrow
// portrait/fractional-scale work areas before popup padding was counted.
for (const workAreaWidth of [240, 320, 360]) {
    const layout = computeGridLayout({
        workAreaWidth,
        workAreaHeight: 640,
        sidebarWidth: SIDEBAR_WIDTH,
    });
    assert.ok(layout.columns >= 1 && layout.columns <= 2);
    assert.ok(layout.width > 0);
    assert.ok(layout.width + layout.sidebarWidth + 32 + 6 <= workAreaWidth,
        `launcher must fit a ${workAreaWidth}px logical work area`);
}

// Large text used to consume the nominal 208px grid cell first, collapsing the
// 240px drawer sidebar to zero and making every drawer unreachable. Keep both
// navigation regions usable inside the exact same physical width budget.
const narrowLargeText = computeGridLayout({
    workAreaWidth: 240,
    workAreaHeight: 640,
    textScale: 2,
    sidebarWidth: SIDEBAR_WIDTH,
});
assert.equal(narrowLargeText.columns, 1);
assert.ok(narrowLargeText.sidebarWidth >= 72,
    '240px at 2x text scale must retain a navigable drawer sidebar');
assert.ok(narrowLargeText.width >= 80,
    '240px at 2x text scale must retain a usable application column');
assert.ok(narrowLargeText.width + narrowLargeText.sidebarWidth + 32 + 6 <= 240);

const catalogApps = Array.from({length: 12}, (_, index) => ({
    id: String(index),
    get_id: () => String(index),
    get_windows: () => [{get_user_time: () => index}],
}));
const home = homeApps(catalogApps, catalogApps.slice(0, 7).reverse(),
    catalogApps.slice(6, 10), catalogApps);
assert.deepEqual(home.pinned.map(a => a.id), ['6', '5', '4', '3', '2', '1', '0']);
assert.deepEqual(home.recent.map(a => a.id), ['9', '8', '7', '10', '11']);
const short = fitHome(home, 5, 160, 60, 1);
assert.equal(short.pinned, 5);
assert.equal(short.recent, 5);
assert.ok(2 * (short.heading + short.tile) <= 160);
assert.equal(fitHome(home, 5, 400, 48, 1).pinned, 7);

assert.deepEqual(planAdjacentDrawerReorder(['a', 'b', 'c'], 'b', -1), {
    beforeId: 'a',
    targetIndex: 0,
});
assert.deepEqual(planAdjacentDrawerReorder(['a', 'b', 'c'], 'b', 1), {
    beforeId: null,
    targetIndex: 2,
});
assert.equal(planAdjacentDrawerReorder(['a', 'b', 'c'], 'a', -1), null);
assert.equal(planAdjacentDrawerReorder(['a', 'b', 'c'], 'c', 1), null);

assert.deepEqual(getGridPosition(0, 4), {column: 0, row: 0});
assert.deepEqual(getGridPosition(4, 4), {column: 0, row: 1});
assert.deepEqual(getGridPosition(0, 4, true), {column: 3, row: 0});
assert.deepEqual(getGridPosition(1, 4, true), {column: 2, row: 0});

// A short row still occupies every column, or the homogeneous grid gives its
// few tiles the whole popup width.
assert.equal(trailingCellCount(1, 6), 5);
assert.equal(trailingCellCount(5, 6), 1);
assert.equal(trailingCellCount(6, 6), 0);
assert.equal(trailingCellCount(7, 6), 5);
assert.equal(trailingCellCount(0, 6), 0);
assert.equal(trailingCellCount(1, 0), 0);

assert.equal(moveSelection(0, 10, 4, 'left'), 0);
assert.equal(moveSelection(0, 10, 4, 'right'), 1);
assert.equal(moveSelection(0, 10, 4, 'left', true), 1);
assert.equal(moveSelection(3, 10, 4, 'right'), 3);
assert.equal(moveSelection(5, 10, 4, 'up'), 1);
assert.equal(moveSelection(1, 10, 4, 'up'), -1);
assert.equal(moveSelection(5, 10, 4, 'down'), 9);
assert.equal(moveSelection(5, 10, 4, 'home'), 0);
assert.equal(moveSelection(5, 10, 4, 'end'), 9);

assert.equal(usesPopupMenuParameterObject('50.1'), false);
assert.equal(usesPopupMenuParameterObject('51.alpha'), true);
assert.equal(usesPopupMenuParameterObject('development'), false);
assert.equal(usesPopupMenuParameterObject('development', true), true);

// A size dragged by the user replaces the compact default in both axes. The
// width follows the pointer to the pixel; as many whole columns as fit are
// laid out across it.
const fourK = {
    workAreaWidth: 3840,
    workAreaHeight: 2041,
    sidebarWidth: SIDEBAR_WIDTH,
    chromeHeight: computeHeaderHeight(64) + 40,
};
const defaultFourK = computeGridLayout(fourK);
assert.deepEqual(computeGridLayout({...fourK, gridWidth: 0, gridHeight: 0}), defaultFourK,
    'an unset size must keep the default layout');
const resized = computeGridLayout({...fourK, gridWidth: 837, gridHeight: 700});
assert.equal(resized.width, 837, 'a dragged width is kept to the pixel');
assert.equal(resized.columns, 10, 'as many whole columns as fit');
assert.equal(resized.gridHeight, 700, 'a dragged height may exceed the default budget');
assert.equal(resized.iconSize, defaultFourK.iconSize, 'resizing must not change icon size');
assert.equal(computeGridLayout({...fourK, gridWidth: 237.6}).width, 240,
    'the narrowest dragged width keeps three columns');
assert.equal(computeGridLayout({...fourK, gridWidth: 300}).columns, 3);
// A width saved as columns by the previous version is still honoured.
const legacy = computeGridLayout({...fourK, columns: 4});
assert.equal(legacy.width, 4 * legacy.cellWidth);
assert.equal(legacy.columns, 4);
assert.equal(computeGridLayout({...fourK, gridWidth: 500, columns: 4}).width, 500,
    'a pixel width replaces the old column count');

// The monitor still bounds a saved size, so a size dragged on a large screen
// opens inside a small one with room left for the rest of the popup.
const laptop = computeGridLayout({
    workAreaWidth: 1366,
    workAreaHeight: 700,
    sidebarWidth: SIDEBAR_WIDTH,
    chromeHeight: computeHeaderHeight(64) + 40,
    gridWidth: 4000,
    gridHeight: 4000,
});
assert.ok(laptop.width + laptop.sidebarWidth + 50 <= 1366,
    `a saved width must fit the monitor: ${laptop.width}`);
assert.ok(laptop.gridHeight + computeHeaderHeight(64) + 40 + 138 <= 700,
    `a saved height must fit the monitor: ${laptop.gridHeight}`);
const narrowest = computeGridLayout({...fourK, gridWidth: 10, gridHeight: 10});
assert.equal(narrowest.columns, MIN_RESIZED_COLUMNS, 'a drag keeps a usable width');
assert.equal(narrowest.gridHeight, 160, 'a drag keeps a usable height');
const cramped = computeGridLayout({workAreaWidth: 240, workAreaHeight: 600, textScale: 2,
    sidebarWidth: SIDEBAR_WIDTH, gridWidth: 900});
const crampedDefault = computeGridLayout({workAreaWidth: 240, workAreaHeight: 600, textScale: 2,
    sidebarWidth: SIDEBAR_WIDTH});
assert.ok(cramped.width + cramped.sidebarWidth <= crampedDefault.width + crampedDefault.sidebarWidth,
    `a saved width must not overflow a tiny work area: ${JSON.stringify(cramped)}`);
const tiny = computeGridLayout({workAreaWidth: 300, workAreaHeight: 600, gridWidth: 640});
assert.ok(tiny.width <= 300 - 32 && tiny.columns >= 1,
    `the minimum gives way where the monitor cannot fit it: ${JSON.stringify(tiny)}`);

// The rim resizes; the edge whose arrow points at the dock does not.
const surface = {x: 1000, y: 1500, width: 680, height: 560};
const BOTTOM = 2;
const LEFT = 3;
assert.deepEqual(findResizeEdge({x: 1300, y: 1503}, surface, BOTTOM), {x: 0, y: -1});
assert.deepEqual(findResizeEdge({x: 1300, y: 1497}, surface, BOTTOM), {x: 0, y: -1},
    'the band reaches a little outside the visible edge');
assert.deepEqual(findResizeEdge({x: 1676, y: 1800}, surface, BOTTOM), {x: 1, y: 0});
assert.deepEqual(findResizeEdge({x: 1004, y: 1800}, surface, BOTTOM), {x: -1, y: 0});
assert.deepEqual(findResizeEdge({x: 1676, y: 1515}, surface, BOTTOM), {x: 1, y: -1},
    'corners are wider than the bands they join');
assert.equal(findResizeEdge({x: 1300, y: 2057}, surface, BOTTOM), null,
    'the arrow edge stays on the dock');
assert.deepEqual(findResizeEdge({x: 1004, y: 2057}, surface, BOTTOM), {x: -1, y: 0},
    'a corner on the arrow edge resizes only along the other axis');
assert.equal(findResizeEdge({x: 1300, y: 1800}, surface, BOTTOM), null);
assert.equal(findResizeEdge({x: 1300, y: 1490}, surface, BOTTOM), null);
assert.equal(findResizeEdge({x: 1004, y: 1800}, surface, LEFT), null,
    'a popup beside a left dock keeps its left edge on the dock');
assert.deepEqual(findResizeEdge({x: 1676, y: 1800}, surface, LEFT), {x: 1, y: 0});

// The dragged edge lands where the pointer holds it, to the pixel. Along the
// dock the popup stays centred on its button, so both edges move: the size
// changes by twice the pointer's travel. Away from the dock, by the travel.
const chrome = {width: 200, height: 240};
const popup = {x: 1000, y: 1500, width: 680, height: 560};
const button = {x: 1340, y: 2110};
const plan = (edge, target, arrowSide = BOTTOM, surface = popup, sourceCenter = button) =>
    planLauncherResize({edge, arrowSide, target, surface, sourceCenter, chrome});
assert.deepEqual(plan({x: 1, y: 0}, {x: 1680 + 80, y: 0}), {gridWidth: 680 + 160 - 200, gridHeight: null},
    'a centred popup widens on both sides');
assert.deepEqual(plan({x: -1, y: 0}, {x: 1000 + 80, y: 0}), {gridWidth: 680 - 160 - 200, gridHeight: null});
assert.deepEqual(plan({x: 1, y: 0}, {x: 1680 + 7, y: 0}), {gridWidth: 680 + 14 - 200, gridHeight: null},
    'a small drag is a small change, not a column');
assert.deepEqual(plan({x: 0, y: -1}, {x: 0, y: 1500 - 100}), {gridWidth: null, gridHeight: 560 + 100 - 240},
    'away from the dock the edge moves by the travel');
assert.deepEqual(plan({x: 1, y: -1}, {x: 1680 + 40, y: 1500 - 100}),
    {gridWidth: 680 + 80 - 200, gridHeight: 560 + 100 - 240});

// Pushed against the left of the screen, the popup is no longer centred on its
// button: its left side is held, so the right edge alone follows the pointer.
const pushed = {x: 8, y: 1500, width: 680, height: 560};
const nearLeft = {x: 200, y: 2110};
assert.equal(plan({x: 1, y: 0}, {x: 688 + 80, y: 0}, BOTTOM, pushed, nearLeft).gridWidth,
    680 + 80 - 200, 'a held side leaves the dragged edge to move alone');
assert.equal(plan({x: -1, y: 0}, {x: 8 - 80, y: 0}, BOTTOM, pushed, nearLeft).gridWidth,
    680 - 200, 'an edge held by the screen cannot be dragged past it');
assert.ok(plan({x: -1, y: 0}, {x: 8 + 80, y: 0}, BOTTOM, pushed, nearLeft).gridWidth < 680 - 200,
    'drawn back in, a held edge shrinks the popup');

// Beside a left dock the axes swap: the width follows the pointer one for one
// and the height, centred on the button, moves both edges.
const side = {x: 90, y: 600, width: 680, height: 560};
const sideButton = {x: 40, y: 880};
assert.deepEqual(plan({x: 1, y: 0}, {x: 770 + 80, y: 0}, LEFT, side, sideButton),
    {gridWidth: 680 + 80 - 200, gridHeight: null});
assert.deepEqual(plan({x: 0, y: 1}, {x: 0, y: 1160 + 50}, LEFT, side, sideButton),
    {gridWidth: null, gridHeight: 560 + 100 - 240});

// Drawn in far enough, a popup the screen was holding centres on its button
// again, and the size must be the one that lands the edge there at once.
const heldPlan = targetY => planLauncherResize({
    edge: {x: 0, y: 1},
    arrowSide: LEFT,
    target: {x: 0, y: targetY},
    surface: {x: 90, y: 8, width: 680, height: 900},
    sourceCenter: {x: 40, y: 300},
    chrome,
}).gridHeight;
assert.equal(heldPlan(700), 692 - 240, 'while still held, only the dragged edge moves');
assert.equal(heldPlan(560), 520 - 240, 'shrinking past the screen edge must recentre in one step');
