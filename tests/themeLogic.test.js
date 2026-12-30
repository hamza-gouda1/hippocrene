// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run, loadLib} from './support/kit.js';

const {LIGHT_PANEL_FG_THRESHOLD, relativeLuminance, isLightShell} =
    await loadLib('themeLogic.js');

test('relativeLuminance computes WCAG sRGB luminance and rejects invalid inputs', () => {
    eq(relativeLuminance([0, 0, 0]), 0);
    eq(relativeLuminance([1, 1, 1]), 1);
    const merlotInk = relativeLuminance([0x2b / 255, 0x1a / 255, 0x1e / 255]);
    assert(merlotInk > 0.01 && merlotInk < 0.02, `Merlot-Day ink luminance (${merlotInk})`);
    const bordeauxInk = relativeLuminance([0xf3 / 255, 0xec / 255, 0xee / 255]);
    assert(bordeauxInk > 0.8 && bordeauxInk < 0.9, `Bordeaux ink luminance (${bordeauxInk})`);
    // Clamps out-of-range finite numbers
    eq(relativeLuminance([-1, 0, 2]), relativeLuminance([0, 0, 1]));
    // Rejects invalid inputs
    for (const bad of [null, undefined, [], [1, 2], [NaN, 0, 0], [0, Infinity, 0], 'white'])
        assert(Number.isNaN(relativeLuminance(bad)), `invalid input returns NaN: ${bad}`);
});

test('isLightShell detects light themes via panel ink and color-scheme', () => {
    eq(LIGHT_PANEL_FG_THRESHOLD, 0.35);
    // Merlot-Day dark panel ink (#2B1A1E) wins even when color-scheme is default or prefer-dark
    eq(isLightShell({panelFgLuminance: 0.0135, colorScheme: 'default'}), true);
    eq(isLightShell({panelFgLuminance: 0.0135, colorScheme: 'prefer-dark'}), true);
    eq(isLightShell({panelFgLuminance: 0.0135, colorScheme: 'prefer-light'}), true);
    // Dark shell themes (Yaru, Bordeaux, Oxblood-Noir) stay dark when color-scheme is default/prefer-dark
    eq(isLightShell({panelFgLuminance: 0.85, colorScheme: 'default'}), false);
    eq(isLightShell({panelFgLuminance: 0.85, colorScheme: 'prefer-dark'}), false);
    // prefer-light switches to light when panel ink isn't dark or is unavailable
    eq(isLightShell({panelFgLuminance: 0.85, colorScheme: 'prefer-light'}), true);
    eq(isLightShell({panelFgLuminance: NaN, colorScheme: 'prefer-light'}), true);
    // Defaults stay dark
    eq(isLightShell({}), false);
    eq(isLightShell(), false);
    eq(isLightShell({panelFgLuminance: NaN, colorScheme: 'default'}), false);
    eq(isLightShell({panelFgLuminance: 0.35, colorScheme: 'default'}), false);
});

await run('themeLogic');
