// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    Cogl,
    Meta,
    St,
} from './dependencies/gi.js';

import {Main} from './dependencies/shell/ui.js';

import {
    Docking,
    Utils,
} from './imports.js';

import {
    connectOwnedSignals,
    disconnectOwnedSignals,
    LifecycleState,
    runCleanupTasks,
} from './lifecycle.js';

const {signals: Signals} = imports;

/*
 * DEFAULT:  transparency given by theme
 * FIXED:    constant transparency chosen by user
 * DYNAMIC:  apply 'transparent' style when no windows are close to the dock
 * */
const TransparencyMode = {
    DEFAULT:  0,
    FIXED:    1,
    DYNAMIC:  3,
};

const Labels = Object.freeze({
    TRANSPARENCY: Symbol('transparency'),
    THEME_CHANGED: Symbol('theme-changed'),
});

export const PositionStyleClass = Object.freeze([
    'top',
    'right',
    'bottom',
    'left',
]);

/**
 * Manage theme customization and custom theme support
 */
export class ThemeManager {
    constructor(dock) {
        // Establish cleanup ownership before any signal, style, or child
        // object can be published. XDock assigns ThemeManager only after
        // this constructor returns, so rollback must be internal here.
        this._signalsHandler = null;
        this._transparency = null;
        this._shellSettings = null;
        this._actor = dock;
        this._dash = dock.dash;
        this._destroyed = false;
        this._lifecycle = new LifecycleState(
            'theme manager',
            () => this._cleanup(),
            (error, operation) => logError(error, `Destroying ${operation}`));

        this._lifecycle.enable(() => this._initialize());
    }

    _initialize() {
        // A handler without a parent has no constructor-time external signal.
        // ThemeManager's lifecycle owns it directly and still listens for the
        // dock actor's destroy signal below.
        this._signalsHandler = new Utils.GlobalSignalsHandler();
        this._shellSettings = St.Settings.get();
        this._rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        this._lastBackgroundStyle = undefined;
        this._bindSettingsChanges();

        // initialize colors with generic values
        this._customizedBackground = 'rgba(0,0,0,0)';
        this._customizedBorder = 'rgba(0,0,0,0)';
        this._transparency = new Transparency(this._actor);

        this._signalsHandler.add([
            // update :overview pseudoclass
            Main.overview,
            'showing',
            this._onOverviewShowing.bind(this),
        ], [
            Main.overview,
            'hiding',
            this._onOverviewHiding.bind(this),
        ]);

        this._signalsHandler.addWithLabel(Labels.THEME_CHANGED,
            St.ThemeContext.get_for_stage(global.stage), 'changed',
            () => {
                this._transparency.invalidateThemeCache();
                this.updateCustomTheme();
            });
        this._signalsHandler.addWithLabel(Labels.THEME_CHANGED,
            this._shellSettings, 'notify::high-contrast',
            () => this.updateCustomTheme());

        const maybeUpdateCustomTheme = () => {
            if (this._actor.mapped) {
                this._signalsHandler.unblockWithLabel(Labels.THEME_CHANGED);
                this.updateCustomTheme();
            } else {
                this._signalsHandler.blockWithLabel(Labels.THEME_CHANGED);
            }
        };

        this._signalsHandler.add(this._actor, 'notify::mapped',
            () => maybeUpdateCustomTheme());

        maybeUpdateCustomTheme();

        // Set the initial overview pseudo-class state.
        if (Main.overview.visible)
            this._onOverviewShowing();
        else
            this._onOverviewHiding();

        // destroy themeManager when the managed actor is destroyed (e.g. extension unload)
        // in order to disconnect signals
        this._signalsHandler.add(this._actor, 'destroy', () => this.destroy());
    }

    destroy() {
        return this._lifecycle.destroy();
    }

    _cleanup() {
        this._destroyed = true;
        const errors = runCleanupTasks([
            ['theme manager destroy signal', () => this.emit('destroy')],
            ['theme transparency', () => this._transparency?.destroy()],
            ['theme signals', () => this._signalsHandler?.destroy()],
        ], (error, operation) =>
            logError(error, `Destroying theme manager ${operation}`));

        this._transparency = null;
        this._shellSettings = null;
        this._signalsHandler = null;
        this._actor = null;
        this._dash = null;
        return errors;
    }

    _onOverviewShowing() {
        this._actor.add_style_pseudo_class('overview');
    }

    _onOverviewHiding() {
        this._actor.remove_style_pseudo_class('overview');
    }

    _setBackgroundStyle(style) {
        if (style === this._lastBackgroundStyle)
            return;
        this._lastBackgroundStyle = style;
        this._dash._background.set_style(style);
    }

    _readBaseThemeMetrics() {
        // Measure theme defaults without inline overrides at most once per
        // updateCustomTheme() pass. Clearing inline style only when one is
        // currently set avoids redundant CSS re-resolution.
        if (this._dash._background.get_style() !== null) {
            this._dash._background.set_style(null);
            this._lastBackgroundStyle = null;
        }

        const themeNode = this._dash._background.get_theme_node();
        const backgroundColor = themeNode.get_background_color();

        // Inside border-color (opposite the dock edge).
        const position = Utils.getPosition();
        const oppositeSide = (position + 2) % 4;
        const innerBorderColor = themeNode.get_border_color(oppositeSide);
        const topBorderColor = themeNode.get_border_color(St.Side.TOP);
        const topBorderWidth = themeNode.get_border_width(St.Side.TOP);

        return {backgroundColor, innerBorderColor, topBorderColor, topBorderWidth};
    }

    _computeCustomizedColors(backgroundColor, innerBorderColor) {
        if (!backgroundColor)
            return;

        const {settings} = Docking.DockManager;
        const newAlpha = settings.backgroundOpacity;

        // Default opacity-adjusted colors from theme defaults.
        const backgroundAlpha = Math.max(Math.round(backgroundColor.alpha / 2.55) / 100, .001);
        const rawBorderAlpha = Math.round(innerBorderColor.alpha / 2.55) / 100;
        const borderAlpha = Math.min((rawBorderAlpha / backgroundAlpha) * newAlpha, 1);

        this._customizedBackground = `rgba(${
            backgroundColor.red},${
            backgroundColor.green},${
            backgroundColor.blue},${
            newAlpha})`;
        this._customizedBorder = `rgba(${
            innerBorderColor.red},${
            innerBorderColor.green},${
            innerBorderColor.blue},${
            borderAlpha})`;

        if (settings.customBackgroundColor) {
            let colorAlpha = Math.round(backgroundColor.alpha / 2.55) / 100;
            const customColorStr = settings.backgroundColor;
            const [ret, color] = Cogl.Color.from_string(customColorStr);
            if (!ret) {
                logError(new Error(`${customColorStr} is not a valid color string`));
                return;
            }

            if (settings.transparencyMode === TransparencyMode.FIXED) {
                colorAlpha = settings.backgroundOpacity;
                this._customizedBackground =
                    `rgba(${color.red}, ${color.green}, ${color.blue}, ${colorAlpha})`;
            } else {
                this._customizedBackground = customColorStr;
            }

            this._customizedBorder = this._customizedBackground;

            if (settings.transparencyMode === TransparencyMode.DYNAMIC) {
                color.alpha = colorAlpha * 255;
                this._transparency.setColor(color);
            }
        } else if (settings.transparencyMode === TransparencyMode.DYNAMIC) {
            this._transparency.setColor(backgroundColor);
        }
    }

    _updateCustomStyleClasses() {
        const {settings} = Docking.DockManager;

        if (settings.applyCustomTheme)
            this._actor.add_style_class_name('xdock');
        else
            this._actor.remove_style_class_name('xdock');

        if (settings.customThemeShrink)
            this._actor.add_style_class_name('shrink');
        else
            this._actor.remove_style_class_name('shrink');

        if (settings.runningIndicatorStyle !== 0)
            this._actor.add_style_class_name('running-dots');
        else
            this._actor.remove_style_class_name('running-dots');

        // If the built-in theme option is not selected
        if (!settings.applyCustomTheme) {
            if (settings.forceStraightCorner)
                this._actor.add_style_class_name('straight-corner');
            else
                this._actor.remove_style_class_name('straight-corner');
        } else {
            this._actor.remove_style_class_name('straight-corner');
        }
    }

    updateCustomTheme() {
        if (this._destroyed)
            throw new Error(`Impossible to update a destroyed ${this.constructor.name}`);
        this._updateCustomStyleClasses();
        this._adjustTheme();
        this.emit('updated');
    }

    /**
     * Single-pass background styling: reads base theme colors at most once and
     * writes inline style at most once only when changed.
     */
    _adjustTheme() {
        const {settings} = Docking.DockManager;
        this._transparency.disable();

        // High contrast owns the final say over either the built-in or Shell
        // theme path. Blur My Shell deliberately removes its effect on the
        // same St.Settings signal, while XDock supplies this opaque
        // fallback on the contract background actor. Keeping those ownership
        // boundaries separate prevents either extension from reaching into
        // the other's private state.
        const highContrast = this._shellSettings?.high_contrast ?? false;

        // If built-in theme is enabled do nothing else unless accessibility
        // requires an opaque surface.
        if (settings.applyCustomTheme && !highContrast) {
            this._setBackgroundStyle(null);
            return;
        }

        const {
            backgroundColor,
            innerBorderColor,
            topBorderColor: borderColor,
            topBorderWidth: borderWidth,
        } = this._readBaseThemeMetrics();

        const position = Utils.getPosition(settings);

        // Copy border styles to the side missing from the default Shell theme.
        let borderMissingStyle = '';
        if (this._rtl && (position !== St.Side.RIGHT)) {
            borderMissingStyle = `border-right: ${borderWidth}px solid ${
                borderColor.to_string()};`;
        } else if (!this._rtl && (position !== St.Side.LEFT)) {
            borderMissingStyle = `border-left: ${borderWidth}px solid ${
                borderColor.to_string()};`;
        }

        let newStyle = borderMissingStyle;

        if (highContrast) {
            newStyle += `background-color: rgba(${backgroundColor.red}, ` +
                `${backgroundColor.green}, ${backgroundColor.blue}, 1); ` +
                `border-color: rgba(${borderColor.red}, ${borderColor.green}, ` +
                `${borderColor.blue}, 1); transition-delay: 0s; ` +
                'transition-duration: 0ms;';
            this._setBackgroundStyle(newStyle);
            return;
        }

        this._computeCustomizedColors(backgroundColor, innerBorderColor);

        // Customize background in a single style application.
        const fixedTransparency = settings.transparencyMode === TransparencyMode.FIXED;
        const defaultTransparency = settings.transparencyMode === TransparencyMode.DEFAULT;
        if (!defaultTransparency && !fixedTransparency) {
            this._transparency.setBaseStyle(newStyle);
            this._transparency.enable();
            this._lastBackgroundStyle = this._dash._background.get_style();
        } else if (!defaultTransparency || settings.customBackgroundColor) {
            newStyle = `${newStyle}background-color:${this._customizedBackground}; ` +
                       `border-color:${this._customizedBorder}; ` +
                       'transition-delay: 0s; transition-duration: 0.250s;';
            this._setBackgroundStyle(newStyle);
        } else {
            this._setBackgroundStyle(newStyle || null);
        }
    }

    _bindSettingsChanges() {
        const keys = ['transparency-mode',
            'customize-alphas',
            'min-alpha',
            'max-alpha',
            'background-opacity',
            'custom-background-color',
            'background-color',
            'apply-custom-theme',
            'custom-theme-shrink',
            'running-indicator-style',
            'extend-height',
            'force-straight-corner'];

        this._signalsHandler.addWithLabel(Labels.THEME_CHANGED, ...keys.map(key => [
            Docking.DockManager.settings,
            `changed::${key}`,
            () => this.updateCustomTheme(),
        ]));
    }
}
Signals.addSignalMethods(ThemeManager.prototype);

/**
 * The following class is based on the following upstream commit:
 * https://git.gnome.org/browse/gnome-shell/commit/?id=447bf55e45b00426ed908b1b1035f472c2466956
 * Transparency when free-floating
 */
class Transparency {
    constructor(dock) {
        this._dash = dock.dash;
        this._actor = this._dash._container;
        this._backgroundActor = this._dash._background;
        this._dockActor = dock;
        this._dock = dock;
        this._panel = Main.panel;
        this._position = Utils.getPosition();

        // All these properties are replaced with the ones in the .dummy-opaque
        // and .dummy-transparent css classes
        this._backgroundColor = '0,0,0';
        this._transparentAlpha = '0.2';
        this._opaqueAlpha = '1';
        this._transparentAlphaBorder = '0.1';
        this._opaqueAlphaBorder = '0.5';
        this._transparentTransition = '0ms';
        this._opaqueTransition = '0ms';
        this._baseActorStyle = '';
        this._cachedThemeAlphas = null;
        this._lastAppliedStyle = null;

        this._signalsHandler = new Utils.GlobalSignalsHandler();
        this._trackedWindows = new Map();
    }

    invalidateThemeCache() {
        this._cachedThemeAlphas = null;
    }

    setBaseStyle(style) {
        this._baseActorStyle = style || '';
    }

    enable() {
        // ensure I never double-register/inject
        // although it should never happen
        this.disable();

        this._lastAppliedStyle = null;

        this._signalsHandler.addWithLabel(Labels.TRANSPARENCY, [
            global.window_group,
            'child-added',
            this._onWindowActorAdded.bind(this),
        ], [
            global.window_group,
            'child-removed',
            this._onWindowActorRemoved.bind(this),
        ], [
            global.window_manager,
            'switch-workspace',
            this._updateSolidStyle.bind(this),
        ], [
            Main.overview,
            'hiding',
            this._updateSolidStyle.bind(this),
        ], [
            Main.overview,
            'showing',
            this._updateSolidStyle.bind(this),
        ]);

        // Window signals
        global.window_group.get_children().filter(child => {
            // An irrelevant window actor ('Gnome-shell') produces an error when the signals are
            // disconnected, therefore do not add signals to it.
            return child instanceof Meta.WindowActor &&
                   child.get_meta_window().get_wm_class() !== 'Gnome-shell';
        }).forEach(function (win) {
            this._onWindowActorAdded(null, win);
        }, this);

        this._updateStyles();
        if (this._actor.get_stage())
            this._updateSolidStyle();

        this.emit('transparency-enabled');
    }

    disable() {
        const errors = runCleanupTasks([
            // Ensure repeated enable calls cannot double-register even when a
            // prior signal disconnection fails partway through.
            ['transparency signal group', () =>
                this._signalsHandler.removeWithLabel(Labels.TRANSPARENCY)],
            ['tracked window signals', () => this._disconnectTrackedWindows()],
            ['transparency disabled signal', () =>
                this.emit('transparency-disabled')],
        ], (error, operation) =>
            logError(error, `Disabling ${operation}`));

        if (errors.length)
            throw errors[0].error;
        return errors;
    }

    _disconnectTrackedWindows() {
        const errors = runCleanupTasks(
            [...this._trackedWindows.keys()].map((actor, actorIndex) => [
                `window ${actorIndex + 1}`,
                () => disconnectOwnedSignals(this._trackedWindows, actor,
                    (error, signalIndex) => logError(error,
                        `Disconnecting transparency window ${actorIndex + 1} ` +
                        `signal ${signalIndex}`)),
            ]),
            (error, operation) =>
                logError(error, `Disconnecting transparency ${operation}`));
        return errors;
    }

    destroy() {
        const errors = runCleanupTasks([
            ['transparency state', () => this.disable()],
            ['tracked window signals final attempt', () =>
                this._disconnectTrackedWindows()],
            ['transparency signals', () => this._signalsHandler?.destroy()],
        ], (error, operation) =>
            logError(error, `Destroying ${operation}`));

        // Do not retain actor references after the final best-effort pass,
        // even if a disposed actor rejected a stale signal id.
        this._trackedWindows.clear();
        return errors;
    }

    _onWindowActorAdded(container, metaWindowActor) {
        connectOwnedSignals(this._trackedWindows, metaWindowActor,
            ['notify::allocation', 'notify::visible'].map(signal => [
                signal,
                () => this._onTrackedWindowChanged(),
            ]), (error, signalIndex) => logError(error,
                `Rolling back transparency window signal ${signalIndex}`));
    }

    _onWindowActorRemoved(container, metaWindowActor) {
        if (!this._trackedWindows.get(metaWindowActor))
            return;

        disconnectOwnedSignals(this._trackedWindows, metaWindowActor,
            (error, signalIndex) => logError(error,
                `Disconnecting removed transparency window signal ${signalIndex}`));
        this._updateSolidStyle();
    }

    _onTrackedWindowChanged() {
        // Hot path: notify::allocation/visible fire at ~frame rate on every
        // tracked window during drags/resizes/animations. The near/far state
        // rarely flips across those, so skip the full set_style + class swap +
        // emit unless it actually changed. Settings-driven restyles call
        // _updateSolidStyle() directly and always re-apply.
        if (this._dockIsNear() === this._lastSolidStyleIsNear)
            return;
        this._updateSolidStyle();
    }

    _updateSolidStyle() {
        const isNear = this._dockIsNear();
        this._lastSolidStyleIsNear = isNear;
        const targetStyle = isNear ? this._opaque_style : this._transparent_style;
        if (targetStyle !== this._lastAppliedStyle) {
            this._lastAppliedStyle = targetStyle;
            this._backgroundActor.set_style(targetStyle);
        }
        if (isNear) {
            this._dockActor.remove_style_class_name('transparent');
            this._dockActor.add_style_class_name('opaque');
        } else {
            this._dockActor.remove_style_class_name('opaque');
            this._dockActor.add_style_class_name('transparent');
        }

        this.emit('solid-style-updated', isNear);
    }

    _dockIsNear() {
        if (this._dockActor.has_style_pseudo_class('overview'))
            return false;
        /* Get all the windows in the active workspace that are in the primary monitor and visible */
        const activeWorkspace = global.workspace_manager.get_active_workspace();
        const dash = this._dash;
        const windows = activeWorkspace.list_windows().filter(metaWindow => {
            return metaWindow.get_monitor() === dash._monitorIndex &&
                   metaWindow.showing_on_its_workspace() &&
                   metaWindow.get_window_type() !== Meta.WindowType.DESKTOP &&
                   !metaWindow.skip_taskbar;
        });

        /* Check if at least one window is near enough to the panel.
         * If the dock is hidden, we need to account for the space it would take
         * up when it slides out. This is avoid an ugly transition.
         * */
        let factor = 0;
        if (!Docking.DockManager.settings.dockFixed &&
            this._dock.getDockState() === Docking.State.HIDDEN)
            factor = 1;
        const [leftCoord, topCoord] = this._actor.get_transformed_position();
        let threshold;
        if (this._position === St.Side.LEFT)
            threshold = leftCoord + this._actor.get_width() * (factor + 1);
        else if (this._position === St.Side.RIGHT)
            threshold = leftCoord - this._actor.get_width() * factor;
        else if (this._position === St.Side.TOP)
            threshold = topCoord + this._actor.get_height() * (factor + 1);
        else
            threshold = topCoord - this._actor.get_height() * factor;

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const isNearEnough = windows.some(metaWindow => {
            let coord;
            if (this._position === St.Side.LEFT) {
                coord = metaWindow.get_frame_rect().x;
                return coord < threshold + 5 * scale;
            } else if (this._position === St.Side.RIGHT) {
                coord = metaWindow.get_frame_rect().x + metaWindow.get_frame_rect().width;
                return coord > threshold - 5 * scale;
            } else if (this._position === St.Side.TOP) {
                coord = metaWindow.get_frame_rect().y;
                return coord < threshold + 5 * scale;
            } else {
                coord = metaWindow.get_frame_rect().y + metaWindow.get_frame_rect().height;
                return coord > threshold - 5 * scale;
            }
        });

        return isNearEnough;
    }

    _updateStyles() {
        this._getAlphas();

        this._transparent_style = `${this._baseActorStyle}` +
            `background-color: rgba(${
                this._backgroundColor}, ${this._transparentAlpha});` +
            `border-color: rgba(${
                this._backgroundColor}, ${this._transparentAlphaBorder});` +
            `transition-duration: ${this._transparentTransition}ms;`;

        this._opaque_style = `${this._baseActorStyle}` +
            `background-color: rgba(${
                this._backgroundColor}, ${this._opaqueAlpha});` +
            `border-color: rgba(${
                this._backgroundColor},${this._opaqueAlphaBorder});` +
            `transition-duration: ${this._opaqueTransition}ms;`;

        this.emit('styles-updated');
    }

    setColor(color) {
        this._backgroundColor = `${color.red},${color.green},${color.blue}`;
    }

    _getAlphas() {
        if (!this._cachedThemeAlphas) {
            // Measure CSS theme defaults once per theme generation rather than
            // mutating Main.uiGroup on every settings change.
            const dummyObject = new St.Bin({name: 'xdockContainer'});
            Main.uiGroup.add_child(dummyObject);

            dummyObject.add_style_class_name('dummy-opaque');
            let themeNode = dummyObject.get_theme_node();
            const opaqueAlpha = themeNode.get_background_color().alpha / 255;
            const opaqueAlphaBorder = themeNode.get_border_color(0).alpha / 255;
            const opaqueTransition = themeNode.get_transition_duration();

            dummyObject.remove_style_class_name('dummy-opaque');
            dummyObject.add_style_class_name('dummy-transparent');
            themeNode = dummyObject.get_theme_node();
            const transparentAlpha = themeNode.get_background_color().alpha / 255;
            const transparentAlphaBorder = themeNode.get_border_color(0).alpha / 255;
            const transparentTransition = themeNode.get_transition_duration();

            Main.uiGroup.remove_child(dummyObject);
            dummyObject.destroy();

            this._cachedThemeAlphas = {
                opaqueAlpha,
                opaqueAlphaBorder,
                opaqueTransition,
                transparentAlpha,
                transparentAlphaBorder,
                transparentTransition,
            };
        }

        ({
            opaqueAlpha: this._opaqueAlpha,
            opaqueAlphaBorder: this._opaqueAlphaBorder,
            opaqueTransition: this._opaqueTransition,
            transparentAlpha: this._transparentAlpha,
            transparentAlphaBorder: this._transparentAlphaBorder,
            transparentTransition: this._transparentTransition,
        } = this._cachedThemeAlphas);

        const {settings} = Docking.DockManager;

        if (settings.customizeAlphas) {
            this._opaqueAlpha = settings.maxAlpha;
            this._opaqueAlphaBorder = this._opaqueAlpha / 2;
            this._transparentAlpha = settings.minAlpha;
            this._transparentAlphaBorder = this._transparentAlpha / 2;
        }
    }
}
Signals.addSignalMethods(Transparency.prototype);
