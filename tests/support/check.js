// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import System from 'system';

let failures = 0;
let passes = 0;

export function check(cond, message) {
    if (cond) {
        passes++;
        return;
    }
    failures++;
    printerr(`FAIL: ${message}`);
}

function _same(a, b) {
    if (a === b)
        return true;
    if (typeof a === 'number' && typeof b === 'number')
        return Number.isNaN(a) && Number.isNaN(b);
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
        return false;
    const aArr = Array.isArray(a);
    const bArr = Array.isArray(b);
    if (aArr !== bArr)
        return false;
    if (aArr) {
        if (a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i++) {
            if (!_same(a[i], b[i]))
                return false;
        }
        return true;
    }
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length)
        return false;
    return ka.every(k => Object.hasOwn(b, k) && _same(a[k], b[k]));
}

function _fmt(v) {
    if (v === undefined)
        return 'undefined';
    if (v === null)
        return 'null';
    if (typeof v === 'bigint')
        return `${v}n`;
    if (typeof v === 'number')
        return Number.isNaN(v) || !Number.isFinite(v) ? String(v) : JSON.stringify(v);
    if (Array.isArray(v))
        return `[${v.map(_fmt).join(',')}]`;
    if (typeof v === 'object') {
        const entries = Object.keys(v).map(k => `${JSON.stringify(k)}:${_fmt(v[k])}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(v);
}

export function equal(actual, expected, message) {
    check(_same(actual, expected),
        `${message}: expected ${_fmt(expected)}, got ${_fmt(actual)}`);
}

export function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

export async function until(fn, ms = 3000) {
    const end = GLib.get_monotonic_time() + ms * 1000;
    while (!fn()) {
        if (GLib.get_monotonic_time() > end)
            return false;
        await sleep(10);
    }
    return true;
}

export function finish(name) {
    print(`${name}: ${passes} passed, ${failures} failed`);
    System.exit(failures ? 1 : 0);
}
