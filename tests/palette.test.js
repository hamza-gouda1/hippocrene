// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import System from 'system';
import {
    extractPalette, contrast, DEFAULT_PALETTE,
    LIGHT_BACKGROUND, LIGHT_GLYPH, LIGHT_NEUTRAL_ACCENT,
    accentForTheme, radialPaletteForTheme,
} from '../extension/lib/palette.js';

const BG = [0x17 / 255, 0x1a / 255, 0x21 / 255];
let failures = 0;
let checks = 0;

function check(cond, msg) {
    checks++;
    if (!cond) {
        failures++;
        print(`FAIL: ${msg}`);
    }
}

function solid(w, h, rgb, a = 255, channels = 4) {
    const px = new Uint8Array(w * h * channels);
    for (let i = 0; i < w * h; i++) {
        px[i * channels] = rgb[0];
        px[i * channels + 1] = rgb[1];
        px[i * channels + 2] = rgb[2];
        if (channels === 4)
            px[i * channels + 3] = a;
    }
    return {pixels: px, width: w, height: h, rowstride: w * channels, channels};
}

function paint(img, x0, y0, x1, y1, rgb) {
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const o = y * img.rowstride + x * img.channels;
            img.pixels[o] = rgb[0];
            img.pixels[o + 1] = rgb[1];
            img.pixels[o + 2] = rgb[2];
        }
    }
}

function valid(p) {
    return Array.isArray(p) && p.length === 3 &&
        p.every(c => c.length === 3 && c.every(v => Number.isFinite(v) && v >= 0 && v <= 1));
}

function hue(c) {
    const [r, g, b] = c;
    return Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI;
}

function chroma(c) {
    return Math.max(...c) - Math.min(...c);
}

function hueDist(a, b) {
    const d = Math.abs(hue(a) - hue(b)) % 360;
    return d > 180 ? 360 - d : d;
}

// Default palette and copies
check(valid(DEFAULT_PALETTE), 'default is valid');
check(contrast(DEFAULT_PALETTE[0], BG) >= 4.5, 'default primary contrast');
const bads = [
    null, undefined, 5, {}, {pixels: new Uint8Array(0), width: 0, height: 0, rowstride: 0, channels: 4},
    solid(4, 4, [200, 20, 20], 255, 2),
    solid(4, 4, [200, 20, 20], 255, 5),
    solid(4, 4, [200, 20, 20], 255, 4.5),
    {...solid(4, 4, [200, 20, 20]), width: -4},
    {...solid(4, 4, [200, 20, 20]), width: 4.5},
    {...solid(4, 4, [200, 20, 20]), width: NaN},
    {...solid(4, 4, [200, 20, 20]), rowstride: 8},
    {...solid(4, 4, [200, 20, 20]), rowstride: 'x'},
    {...solid(4, 4, [200, 20, 20]), pixels: new Uint8Array(30)},
    {...solid(4, 4, [200, 20, 20]), pixels: null},
    {...solid(4, 4, [200, 20, 20]), pixels: {length: NaN}},
    {...solid(4, 4, [200, 20, 20]), width: 1e9, height: 1e9},
    solid(8, 8, [200, 20, 20], 0),
    solid(8, 8, [200, 20, 20], 100),
];
for (const [i, b] of bads.entries()) {
    const p = extractPalette(b);
    check(JSON.stringify(p) === JSON.stringify(DEFAULT_PALETTE), `bad input ${i} gives default`);
    check(p !== DEFAULT_PALETTE && p[0] !== DEFAULT_PALETTE[0], `bad input ${i} is a copy`);
    p[0][0] = 0.5;
    check(DEFAULT_PALETTE[0][0] !== 0.5, 'default untouched');
}

// Colour covers
const red = extractPalette(solid(64, 64, [200, 30, 30]));
check(valid(red), 'red valid');
check(contrast(red[0], BG) >= 4.5, 'red primary contrast');
check(Math.abs(hue(red[0]) - hue([0.78, 0.1, 0.1])) < 25, 'red keeps hue');
check(contrast(red[1], BG) < contrast(red[0], BG), 'deep is darker than primary');
// The shader darkens `deep`, so a nearly black one would hide the liquid.
check(contrast(red[1], BG) > 1.5 && contrast(red[1], [1, 1, 1]) > 3, 'deep is a mid-tone');
check(contrast(DEFAULT_PALETTE[1], BG) > 1.5, 'default deep is a mid-tone');

for (const [name, rgb] of [['black', [0, 0, 0]], ['white', [255, 255, 255]], ['grey', [128, 128, 128]],
    ['dark grey', [30, 30, 30]]]) {
    const p = extractPalette(solid(64, 64, rgb));
    check(valid(p), `${name} valid`);
    check(contrast(p[0], BG) >= 4.5, `${name} contrast`);
    check(p.every(c => chroma(c) < 0.1), `${name} stays neutral`);
}
const rgbGrey = extractPalette(solid(32, 32, [90, 90, 90], 255, 3));
check(valid(rgbGrey) && rgbGrey.every(c => chroma(c) < 0.1), '3-channel grey neutral');

// Small vivid area becomes accent; stray pixels do not
const mix = solid(100, 100, [30, 60, 200]);
paint(mix, 0, 0, 100, 15, [230, 190, 20]);
const pm = extractPalette(mix);
check(hueDist(pm[0], pm[2]) > 40, 'small vivid area becomes accent');
check(hueDist(pm[0], [0.1, 0.2, 0.8]) < 30, 'main hue is blue');

const stray = solid(100, 100, [30, 60, 200]);
paint(stray, 50, 50, 52, 51, [250, 20, 20]);
const ps = extractPalette(stray);
check(hueDist(ps[2], [0.98, 0.08, 0.08]) > 40, 'stray pixels are not the accent');
check(valid(ps) && ps[2][0] >= 0, 'stray valid');

// Single hue gives a different-hue accent anyway
check(hueDist(red[0], red[2]) > 15, 'derived accent differs');

// Rowstride and short last row
const padded = solid(10, 10, [20, 200, 60]);
const wide = new Uint8Array(10 * 48);
for (let y = 0; y < 10; y++)
    wide.set(padded.pixels.subarray(y * 40, y * 40 + 40), y * 48);
wide.fill(255, 0, 0);
const pw = extractPalette({pixels: wide, width: 10, height: 10, rowstride: 48, channels: 4});
check(hueDist(pw[0], [0.1, 0.8, 0.25]) < 20, 'rowstride respected');
const short = wide.subarray(0, 9 * 48 + 40);
const psh = extractPalette({pixels: short, width: 10, height: 10, rowstride: 48, channels: 4});
check(JSON.stringify(psh) === JSON.stringify(pw), 'short last row accepted');
check(JSON.stringify(extractPalette({pixels: wide.subarray(0, 9 * 48 + 39), width: 10, height: 10,
    rowstride: 48, channels: 4})) === JSON.stringify(DEFAULT_PALETTE), 'one byte short is rejected');

// Sample count and spread: count reads through a Proxy-free counting array
{
    const img = solid(2000, 2000, [10, 120, 200]);
    let reads = 0;
    const counted = new Proxy(img.pixels, {
        get(t, k) {
            if (typeof k === 'string' && /^\d+$/.test(k))
                reads++;
            return t[k];
        },
    });
    const sampled = extractPalette({...img, pixels: counted});
    check(reads > 0 && reads <= 1024 * 4, `reads between 1 and 1024 pixels (${reads})`);
    check(hueDist(sampled[0], [10 / 255, 120 / 255, 200 / 255]) < 20, 'sampled blue hue preserved');

    // Extreme aspect ratio (10000x1) must still respect MAX_SAMPLES (1024)
    const strip = solid(10000, 1, [20, 180, 90]);
    let stripReads = 0;
    const countedStrip = new Proxy(strip.pixels, {
        get(t, k) {
            if (typeof k === 'string' && /^\d+$/.test(k))
                stripReads++;
            return t[k];
        },
    });
    const stripPal = extractPalette({...strip, pixels: countedStrip});
    check(stripReads > 0 && stripReads <= 1024 * 4, `10000x1 reads <= 1024 pixels (${stripReads})`);
    check(hueDist(stripPal[0], [20 / 255, 180 / 255, 90 / 255]) < 20, '10000x1 hue preserved');

    // Omitted rowstride and NaN pixel channels fall back safely
    const noStride = extractPalette({pixels: padded.pixels, width: 10, height: 10, channels: 4});
    check(hueDist(noStride[0], [0.1, 0.8, 0.25]) < 20, 'omitted rowstride defaults cleanly');
    const nanPx = extractPalette({pixels: [NaN, 10, 20], width: 1, height: 1, channels: 3});
    check(JSON.stringify(nanPx) === JSON.stringify(DEFAULT_PALETTE), 'NaN pixels use default palette');

    // Vertical stripes and a checkerboard that a diagonal or column sampler would miss
    const stripes = solid(1000, 1000, [20, 20, 200]);
    for (let x = 0; x < 1000; x += 2)
        paint(stripes, x, 0, x + 1, 1000, [220, 40, 40]);
    const pst = extractPalette(stripes);
    check(hueDist(pst[0], pst[2]) > 40 && contrast(pst[0], BG) >= 4.5, 'stripes see both colours');
    const rows = solid(1000, 1000, [20, 20, 200]);
    for (let y = 0; y < 1000; y += 2)
        paint(rows, 0, y, 1000, y + 1, [220, 40, 40]);
    const pr = extractPalette(rows);
    check(hueDist(pr[0], pr[2]) > 40, 'row stripes see both colours');
    // Only the left half is vivid green: columns sampling would miss one side
    const half = solid(1000, 1000, [200, 30, 30]);
    paint(half, 500, 0, 1000, 1000, [30, 200, 30]);
    const ph = extractPalette(half);
    check(hueDist(ph[0], ph[2]) > 40, 'halves both found');
}

// Random images
let seed = 12345;
const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
};
for (let n = 0; n < 500; n++) {
    const w = 1 + Math.floor(rnd() * 60);
    const h = 1 + Math.floor(rnd() * 60);
    const channels = rnd() < 0.5 ? 3 : 4;
    const pad = Math.floor(rnd() * 8);
    const rowstride = w * channels + pad;
    const px = new Uint8Array(rowstride * h);
    const mode = Math.floor(rnd() * 4);
    for (let i = 0; i < px.length; i++) {
        px[i] = mode === 0 ? Math.floor(rnd() * 256)
            : mode === 1 ? (rnd() < 0.5 ? 0 : 255)
                : mode === 2 ? Math.floor(rnd() * 40) : 180 + Math.floor(rnd() * 76);
    }
    const img = {pixels: px, width: w, height: h, rowstride, channels};
    const a = extractPalette(img);
    const b = extractPalette(img);
    check(valid(a), `random ${n} range`);
    check(JSON.stringify(a) === JSON.stringify(b), `random ${n} repeatable`);
    const isDefault = JSON.stringify(a) === JSON.stringify(DEFAULT_PALETTE);
    check(isDefault || contrast(a[0], BG) >= 4.5, `random ${n} contrast`);
    check(contrast(a[0], BG) >= 4.5, `random ${n} contrast (any)`);
    const la = accentForTheme(a, true);
    check(valid([la, la, la]), `random ${n} light accent valid`);
    check(contrast(la, LIGHT_BACKGROUND) >= 4.5, `random ${n} light accent vs parchment`);
    check(contrast(la, LIGHT_GLYPH) >= 4.5, `random ${n} light accent vs ivory glyph`);
}

// accentForTheme & radialPaletteForTheme
check(JSON.stringify(accentForTheme(red, false)) === JSON.stringify(red[0]),
    'dark accent returns primary verbatim');
check(accentForTheme(red, false) !== red[0], 'dark accent returns a copy');
check(JSON.stringify(accentForTheme(null, false)) === JSON.stringify(DEFAULT_PALETTE[0]),
    'dark accent null falls back to default');

for (const [name, rgb] of [['white', [255, 255, 255]], ['black', [0, 0, 0]], ['grey', [128, 128, 128]]]) {
    const p = extractPalette(solid(64, 64, rgb));
    const la = accentForTheme(p, true);
    check(JSON.stringify(la) === JSON.stringify(LIGHT_NEUTRAL_ACCENT),
        `${name} cover uses Morning burgundy in light mode`);
    check(contrast(la, LIGHT_BACKGROUND) >= 4.5 && contrast(la, LIGHT_GLYPH) >= 4.5,
        `${name} Morning burgundy meets 4.5:1 on both parchment and ivory`);
}

for (const [name, rgb] of [
    ['red', [200, 30, 30]],
    ['blue', [30, 80, 220]],
    ['green', [30, 190, 80]],
    ['yellow', [245, 210, 60]],
    ['pale-cream', [250, 240, 210]],
    ['orange', [240, 120, 40]],
]) {
    const p = extractPalette(solid(64, 64, rgb));
    const la = accentForTheme(p, true);
    check(contrast(la, LIGHT_BACKGROUND) >= 4.5, `${name} light accent >= 4.5:1 vs parchment`);
    check(contrast(la, LIGHT_GLYPH) >= 4.5, `${name} light accent >= 4.5:1 vs ivory glyph`);
    const rp = radialPaletteForTheme(p, true);
    check(rp.length === 3 && contrast(rp[0], LIGHT_BACKGROUND) >= 4.5 &&
        contrast(rp[2], LIGHT_BACKGROUND) >= 4.5,
    `${name} light radial palette readable on parchment`);
}
const vividBlue = extractPalette(solid(64, 64, [30, 80, 220]));
const lightBlue = accentForTheme(vividBlue, true);
check(hueDist(lightBlue, vividBlue[0]) < 30, 'light mode preserves cover hue');

print(`palette: ${checks - failures}/${checks} checks passed`);
if (failures > 0)
    System.exit(1);
