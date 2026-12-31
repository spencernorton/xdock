// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {
    Clutter,
    Cogl,
    St,
} from './dependencies/gi.js';

import {Main} from './dependencies/shell/ui.js';

import {
    Docking,
    Utils,
} from './imports.js';

const {signals: Signals} = imports;

// DEFAULT leaves the opacity to the theme, FIXED is the user's own.
const TRANSPARENCY_FIXED = 1;

const THEME_CHANGED = Symbol('theme-changed');

export const PositionStyleClass = Object.freeze([
    'top',
    'right',
    'bottom',
    'left',
]);

/**
 * Manage theme customization
 */
export class ThemeManager {
    constructor(dock) {
        this._actor = dock;
        this._dash = dock.dash;
        this._shellSettings = St.Settings.get();
        this._rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        this._lastBackgroundStyle = undefined;
        // The dock owns this, also when something below fails.
        this._signalsHandler = new Utils.GlobalSignalsHandler(dock);

        const update = () => this.updateCustomTheme();
        this._signalsHandler.addWithLabel(THEME_CHANGED, ...[
            'transparency-mode',
            'background-opacity',
            'custom-background-color',
            'background-color',
            'custom-theme-shrink',
        ].map(key => [Docking.DockManager.settings, `changed::${key}`, update]), [
            St.ThemeContext.get_for_stage(global.stage), 'changed', update,
        ], [
            this._shellSettings, 'notify::high-contrast', update,
        ]);

        this._signalsHandler.add([
            Main.overview,
            'showing',
            () => dock.add_style_pseudo_class('overview'),
        ], [
            Main.overview,
            'hiding',
            () => dock.remove_style_pseudo_class('overview'),
        ], [
            dock,
            'notify::mapped',
            () => this._syncMapped(),
        ]);
        this._syncMapped();

        if (Main.overview.visible)
            dock.add_style_pseudo_class('overview');
    }

    _syncMapped() {
        if (this._actor.mapped) {
            this._signalsHandler.unblockWithLabel(THEME_CHANGED);
            this.updateCustomTheme();
        } else {
            this._signalsHandler.blockWithLabel(THEME_CHANGED);
        }
    }

    destroy() {
        return this._signalsHandler.destroy();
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

    // The colours of the background and its border.
    _computeCustomizedColors(backgroundColor, innerBorderColor) {
        const {settings} = Docking.DockManager;
        const newAlpha = settings.backgroundOpacity;

        if (settings.customBackgroundColor) {
            const customColorStr = settings.backgroundColor;
            const [ret, color] = Cogl.Color.from_string(customColorStr);
            if (ret) {
                const custom = settings.transparencyMode === TRANSPARENCY_FIXED
                    ? `rgba(${color.red}, ${color.green}, ${color.blue}, ${newAlpha})`
                    : customColorStr;
                return [custom, custom];
            }
            logError(new Error(`${customColorStr} is not a valid color string`));
        }

        // Default opacity-adjusted colors from theme defaults.
        const backgroundAlpha = Math.max(Math.round(backgroundColor.alpha / 2.55) / 100, .001);
        const rawBorderAlpha = Math.round(innerBorderColor.alpha / 2.55) / 100;
        const borderAlpha = Math.min((rawBorderAlpha / backgroundAlpha) * newAlpha, 1);
        const rgba = ({red, green, blue}, alpha) => `rgba(${red},${green},${blue},${alpha})`;
        return [rgba(backgroundColor, newAlpha), rgba(innerBorderColor, borderAlpha)];
    }

    updateCustomTheme() {
        const {settings} = Docking.DockManager;
        if (settings.customThemeShrink)
            this._actor.add_style_class_name('shrink');
        else
            this._actor.remove_style_class_name('shrink');

        this._adjustTheme();
        this.emit('updated');
    }

    /**
     * Single-pass background styling: reads base theme colors at most once and
     * writes inline style at most once only when changed.
     */
    _adjustTheme() {
        const {settings} = Docking.DockManager;
        const {
            backgroundColor,
            innerBorderColor,
            topBorderColor: borderColor,
            topBorderWidth: borderWidth,
        } = this._readBaseThemeMetrics();

        const position = Utils.getPosition();

        // Copy border styles to the side missing from the default Shell theme.
        let newStyle = '';
        if (this._rtl && (position !== St.Side.RIGHT))
            newStyle = `border-right: ${borderWidth}px solid ${borderColor.to_string()};`;
        else if (!this._rtl && (position !== St.Side.LEFT))
            newStyle = `border-left: ${borderWidth}px solid ${borderColor.to_string()};`;

        // High contrast owns the final say over the Shell theme and the user's
        // colours. Blur My Shell deliberately removes its effect on the same
        // St.Settings signal, while XDock supplies this opaque fallback on the
        // contract background actor. Keeping those ownership boundaries
        // separate prevents either extension from reaching into the other's
        // private state.
        if (this._shellSettings.high_contrast) {
            newStyle += `background-color: rgba(${backgroundColor.red}, ` +
                `${backgroundColor.green}, ${backgroundColor.blue}, 1); ` +
                `border-color: rgba(${borderColor.red}, ${borderColor.green}, ` +
                `${borderColor.blue}, 1); transition-delay: 0s; ` +
                'transition-duration: 0ms;';
        } else if (settings.transparencyMode === TRANSPARENCY_FIXED || settings.customBackgroundColor) {
            const [background, border] =
                this._computeCustomizedColors(backgroundColor, innerBorderColor);
            newStyle += `background-color:${background}; border-color:${border}; ` +
                'transition-delay: 0s; transition-duration: 0.250s;';
        }
        this._setBackgroundStyle(newStyle || null);
    }
}
Signals.addSignalMethods(ThemeManager.prototype);
