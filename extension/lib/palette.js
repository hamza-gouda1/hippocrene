// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Cover palette in OKLCH. Pure: no GObject imports, runs under plain gjs.

const BACKGROUND = [0x17 / 255, 0x1a / 255, 0x21 / 255];
export const LIGHT_BACKGROUND = Object.freeze([0xf2 / 255, 0xed / 255, 0xe6 / 255]);
export const LIGHT_GLYPH = Object.freeze([0xff / 255, 0xf7 / 255, 0xf2 / 255]);
export const LIGHT_NEUTRAL_ACCENT = Object.freeze([0x7a / 255, 0x1f / 255, 0x2b / 255]);
const MIN_CONTRAST = 4.5;
const MAX_SAMPLES = 1024;
const BINS = 24;
const BIN_WIDTH = 360 / BINS;
const MIN_CHROMA = 0.04;
const NEUTRAL_HUE = 260;
const MAX_DIMENSION = 1 << 20;

const _DEFAULT = [
    [0.78, 0.84, 0.95],
    [0.29, 0.37, 0.59],
    [0.85, 0.66, 0.94],
];
export const DEFAULT_PALETTE = Object.freeze(_DEFAULT.map(c => Object.freeze(c)));

function _copyDefault() {
    return _DEFAULT.map(c => c.slice());
}

function _lin(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function _gamma(c) {
    return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function _luminance(rgb) {
    return 0.2126 * _lin(rgb[0]) + 0.7152 * _lin(rgb[1]) + 0.0722 * _lin(rgb[2]);
}

export function contrast(a, b) {
    const la = _luminance(a);
    const lb = _luminance(b);
    const r = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    return Number.isFinite(r) ? r : 1;
}

function _toOklch(r8, g8, b8) {
    const r = _lin(r8 / 255), g = _lin(g8 / 255), b = _lin(b8 / 255);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    let h = Math.atan2(B, A) * 180 / Math.PI;
    if (h < 0)
        h += 360;
    return {L, C: Math.hypot(A, B), h};
}

function _linearRgb(L, C, h) {
    const hr = h * Math.PI / 180;
    const A = C * Math.cos(hr), B = C * Math.sin(hr);
    const l = Math.pow(L + 0.3963377774 * A + 0.2158037573 * B, 3);
    const m = Math.pow(L - 0.1055613458 * A - 0.0638541728 * B, 3);
    const s = Math.pow(L - 0.0894841775 * A - 1.291485548 * B, 3);
    return [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
}

function _inGamut(rgb) {
    return rgb.every(c => c >= -1e-6 && c <= 1 + 1e-6);
}

// Lowers chroma until the colour fits sRGB, so hue and lightness stay put.
function _toRgb8(L, C, h) {
    let lo = 0, hi = Math.max(0, C);
    if (_inGamut(_linearRgb(L, hi, h))) {
        lo = hi;
    } else {
        for (let i = 0; i < 24; i++) {
            const mid = (lo + hi) / 2;
            if (_inGamut(_linearRgb(L, mid, h)))
                lo = mid;
            else
                hi = mid;
        }
    }
    return _linearRgb(L, lo, h).map(c => {
        const v = Math.min(1, Math.max(0, _gamma(Math.min(1, Math.max(0, c)))));
        return Math.round(v * 255) / 255;
    });
}

// Raises lightness until the 8-bit result meets the contrast, keeping hue.
function _control(L, C, h) {
    let l = Math.min(0.98, Math.max(0.6, L));
    let rgb = _toRgb8(l, C, h);
    while (contrast(rgb, BACKGROUND) < MIN_CONTRAST && l < 1) {
        l = Math.min(1, l + 0.01);
        rgb = _toRgb8(l, C, h);
    }
    return rgb;
}

function _wrap(h) {
    return ((h % 360) + 360) % 360;
}

function _hueDistance(a, b) {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
}

function _validate(img) {
    if (!img || typeof img !== 'object')
        return null;
    const {pixels, width, height, channels} = img;
    let {rowstride} = img;
    if (channels !== 3 && channels !== 4)
        return null;
    if (!Number.isInteger(width) || !Number.isInteger(height))
        return null;
    if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION)
        return null;
    if (rowstride === undefined || rowstride === null)
        rowstride = width * channels;
    if (!Number.isInteger(rowstride) || rowstride < width * channels)
        return null;
    if (!pixels || !Number.isInteger(pixels.length))
        return null;
    const needed = (height - 1) * rowstride + width * channels;
    if (!Number.isSafeInteger(needed) || pixels.length < needed)
        return null;
    return {pixels, width, height, channels, rowstride};
}

function _hash(x, y) {
    let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y + 0x7f4a7c15, 0x85ebca6b);
    h ^= h >>> 15;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 13;
    return h >>> 0;
}

// Jittered grid: even coverage, and no alignment with striped artwork.
function _sample(img) {
    const {pixels, width, height, channels, rowstride} = img;
    const total = width * height;
    let gx, gy;
    if (total <= MAX_SAMPLES) {
        gx = width;
        gy = height;
    } else {
        gx = Math.min(width, MAX_SAMPLES,
            Math.max(1, Math.round(Math.sqrt(MAX_SAMPLES * width / height))));
        gy = Math.min(height, Math.max(1, Math.floor(MAX_SAMPLES / gx)));
    }
    const out = [];
    for (let j = 0; j < gy; j++) {
        const y0 = Math.floor(j * height / gy);
        const y1 = Math.max(y0 + 1, Math.floor((j + 1) * height / gy));
        for (let i = 0; i < gx; i++) {
            const x0 = Math.floor(i * width / gx);
            const x1 = Math.max(x0 + 1, Math.floor((i + 1) * width / gx));
            const hv = _hash(i, j);
            const x = Math.min(width - 1, x0 + (hv & 0xffff) % (x1 - x0));
            const y = Math.min(height - 1, y0 + (hv >>> 16) % (y1 - y0));
            const o = y * rowstride + x * channels;
            const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b))
                continue;
            if (channels === 4) {
                const a = pixels[o + 3];
                if (!Number.isFinite(a) || a < 128)
                    continue;
            }
            const cl = v => Math.min(255, Math.max(0, v));
            out.push(_toOklch(cl(r), cl(g), cl(b)));
        }
    }
    return out;
}

function _cluster(items) {
    let w = 0, L = 0, C = 0, x = 0, y = 0;
    for (const p of items) {
        w += p.C;
        L += p.L * p.C;
        C += p.C * p.C;
        x += Math.cos(p.h * Math.PI / 180) * p.C;
        y += Math.sin(p.h * Math.PI / 180) * p.C;
    }
    return {
        count: items.length,
        score: w,
        L: L / w,
        C: C / w,
        h: _wrap(Math.atan2(y, x) * 180 / Math.PI),
    };
}

// Finds the strongest hue window among chromatic pixels. A window needs a few
// pixels and a small share of the cover, so stray pixels never win.
function _peak(chromatic, validCount, skipHue) {
    const bins = Array.from({length: BINS}, () => ({score: 0, items: []}));
    for (const p of chromatic) {
        if (skipHue !== null && _hueDistance(p.h, skipHue) < 40)
            continue;
        const bin = bins[Math.floor(p.h / BIN_WIDTH) % BINS];
        bin.score += p.C;
        bin.items.push(p);
    }
    let best = -1, bestScore = 0;
    for (let i = 0; i < BINS; i++) {
        const s = bins[(i + BINS - 1) % BINS].score + bins[i].score + bins[(i + 1) % BINS].score;
        if (s > bestScore + 1e-12) {
            bestScore = s;
            best = i;
        }
    }
    if (best < 0)
        return null;
    const items = [
        ...bins[(best + BINS - 1) % BINS].items,
        ...bins[best].items,
        ...bins[(best + 1) % BINS].items,
    ];
    const minCount = Math.max(4, Math.ceil(validCount * 0.015));
    if (items.length < minCount)
        return null;
    return _cluster(items);
}

export function extractPalette(image) {
    try {
        const img = _validate(image);
        if (!img)
            return _copyDefault();
        const samples = _sample(img);
        if (samples.length === 0)
            return _copyDefault();
        const chromatic = samples.filter(p => p.C >= MIN_CHROMA);
        const main = chromatic.length >= 4 && chromatic.length >= samples.length * 0.05
            ? _peak(chromatic, samples.length, null) : null;

        let primary, deep, accent;
        if (!main || main.C < MIN_CHROMA) {
            let meanL = 0, meanC = 0;
            for (const p of samples) {
                meanL += p.L;
                meanC += p.C;
            }
            meanL /= samples.length;
            meanC = Math.min(0.015, meanC / samples.length);
            primary = _control(Math.max(0.78, meanL), meanC, NEUTRAL_HUE);
            deep = _toRgb8(0.42, meanC, NEUTRAL_HUE);
            accent = _control(0.88, meanC, NEUTRAL_HUE);
        } else {
            const second = _peak(chromatic, samples.length, main.h);
            const useSecond = second && second.C >= 0.06;
            primary = _control(main.L, Math.min(0.22, main.C * 1.15), main.h);
            // A mid-tone: the shader darkens it, so a dark one would turn black.
            deep = _toRgb8(Math.min(0.58, Math.max(0.46, main.L)),
                Math.min(0.17, Math.max(0.06, main.C * 0.95)), main.h);
            if (useSecond) {
                accent = _control(second.L, Math.min(0.24, second.C * 1.15), second.h);
            } else {
                accent = _control(Math.min(0.9, main.L + 0.08),
                    Math.min(0.2, main.C), _wrap(main.h + 40));
            }
        }
        const result = [primary, deep, accent];
        if (!result.every(c => c.every(v => Number.isFinite(v) && v >= 0 && v <= 1)))
            return _copyDefault();
        return result;
    } catch (e) {
        return _copyDefault();
    }
}

function _validRgb(rgb) {
    return (Array.isArray(rgb) || rgb instanceof Float32Array || rgb instanceof Float64Array) &&
        rgb.length >= 3 &&
        Number.isFinite(rgb[0]) && Number.isFinite(rgb[1]) && Number.isFinite(rgb[2]);
}

function _lightAccentFromRgb(src) {
    const {L, C, h} = _toOklch(
        Math.min(1, Math.max(0, src[0])) * 255,
        Math.min(1, Math.max(0, src[1])) * 255,
        Math.min(1, Math.max(0, src[2])) * 255
    );
    if (!Number.isFinite(L) || !Number.isFinite(C) || !Number.isFinite(h) || C < 0.035)
        return LIGHT_NEUTRAL_ACCENT.slice();
    const chroma = Math.min(0.20, Math.max(0.08, C * 1.15));
    let l = Math.min(0.56, Math.max(0.32, L * 0.62));
    let rgb = _toRgb8(l, chroma, h);
    while ((contrast(rgb, LIGHT_BACKGROUND) < MIN_CONTRAST ||
        contrast(rgb, LIGHT_GLYPH) < MIN_CONTRAST) && l > 0.22) {
        l = Math.max(0.22, l - 0.01);
        rgb = _toRgb8(l, chroma, h);
    }
    if (!rgb.every(v => Number.isFinite(v) && v >= 0 && v <= 1))
        return LIGHT_NEUTRAL_ACCENT.slice();
    return rgb;
}

/**
 * Returns the primary accent RGB `[r, g, b]` tuned for the active shell mode.
 * Dark mode returns `palette[0]` verbatim; Morning/light mode preserves hue
 * while ensuring >= 4.5:1 contrast against both `LIGHT_BACKGROUND` and
 * `LIGHT_GLYPH`, falling back to Morning burgundy `#7A1F2B` for neutrals.
 */
export function accentForTheme(palette, isLight = false) {
    const primary = _validRgb(palette?.[0]) ? palette[0] : DEFAULT_PALETTE[0];
    if (!isLight)
        return [primary[0], primary[1], primary[2]];
    return _lightAccentFromRgb(primary);
}

/**
 * Returns a `[primary, deep, accent]` palette whose primary and secondary
 * stops maintain readability inside `RadialVisual` for both Night and Morning.
 */
export function radialPaletteForTheme(palette, isLight = false) {
    const base = Array.isArray(palette) && palette.length >= 3 ? palette : DEFAULT_PALETTE;
    const p0 = _validRgb(base[0]) ? base[0] : DEFAULT_PALETTE[0];
    const p1 = _validRgb(base[1]) ? base[1] : DEFAULT_PALETTE[1];
    const p2 = _validRgb(base[2]) ? base[2] : DEFAULT_PALETTE[2];
    if (!isLight)
        return [[p0[0], p0[1], p0[2]], [p1[0], p1[1], p1[2]], [p2[0], p2[1], p2[2]]];
    return [_lightAccentFromRgb(p0), [p1[0], p1[1], p1[2]], _lightAccentFromRgb(p2)];
}
