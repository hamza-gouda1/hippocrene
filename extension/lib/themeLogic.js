// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure light/dark shell detection logic: no GObject imports, runs under plain gjs.

export const LIGHT_PANEL_FG_THRESHOLD = 0.35;

/**
 * Relative luminance for an sRGB `[r, g, b]` tuple in `[0, 1]`.
 * Returns `NaN` for invalid input.
 */
export function relativeLuminance(rgb) {
    if (!Array.isArray(rgb) && !(rgb instanceof Float32Array) && !(rgb instanceof Float64Array))
        return NaN;
    if (rgb.length < 3)
        return NaN;
    const ch = i => {
        const v = rgb[i];
        if (typeof v !== 'number' || !Number.isFinite(v))
            return NaN;
        const c = Math.min(1, Math.max(0, v));
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const r = ch(0);
    const g = ch(1);
    const b = ch(2);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b))
        return NaN;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Decides whether the Shell chrome is light (Morning / Merlot-Day).
 * Dark panel ink (`panelFgLuminance < 0.35`) takes precedence over
 * `colorScheme` so light shell themes stay matched even when `color-scheme`
 * is `'default'`.
 */
export function isLightShell({panelFgLuminance = NaN, colorScheme = 'default'} = {}) {
    if (typeof panelFgLuminance === 'number' && Number.isFinite(panelFgLuminance) &&
        panelFgLuminance < LIGHT_PANEL_FG_THRESHOLD)
        return true;
    return colorScheme === 'prefer-light';
}
