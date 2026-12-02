// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

const SUPPORT_DIR = GLib.path_get_dirname(
    GLib.filename_from_uri(import.meta.url)[0]);
const LIB_DIR = GLib.build_filenamev([SUPPORT_DIR, '..', '..', 'extension', 'lib']);
const SHELL_SIGNALS = 'resource:///org/gnome/shell/misc/signals.js';

let _tmp = null;

function _read(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder().decode(bytes);
}

// The Shell's signals module does not exist in plain gjs. Copies of the lib
// files get that one import pointed at the test stand-in, and nothing else
// changes, so production files stay untouched.
export function useLib() {
    if (_tmp)
        return;
    _tmp = GLib.Dir.make_tmp('hippocrene-XXXXXX');
    const signals = GLib.filename_to_uri(
        GLib.build_filenamev([SUPPORT_DIR, 'signals.js']), null);
    const dir = Gio.File.new_for_path(LIB_DIR);
    const names = [];
    const en = dir.enumerate_children('standard::name', 0, null);
    for (let info = en.next_file(null); info; info = en.next_file(null))
        names.push(info.get_name());
    for (const name of names) {
        if (!name.endsWith('.js'))
            continue;
        const text = _read(GLib.build_filenamev([LIB_DIR, name]))
            .split(SHELL_SIGNALS).join(signals);
        GLib.file_set_contents(GLib.build_filenamev([_tmp, name]), text);
    }
}

export async function loadLib(name) {
    useLib();
    return import(GLib.filename_to_uri(GLib.build_filenamev([_tmp, name]), null));
}

function _emptyDir(dir) {
    if (!dir.query_exists(null))
        return;
    const en = dir.enumerate_children('standard::name,standard::type',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    for (let info = en.next_file(null); info; info = en.next_file(null)) {
        const child = dir.get_child(info.get_name());
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            _emptyDir(child);
        else
            child.delete(null);
    }
    dir.delete(null);
}

function _cleanup() {
    if (!_tmp)
        return;
    const path = _tmp;
    _tmp = null;
    try {
        _emptyDir(Gio.File.new_for_path(path));
    } catch (e) {
        // Ignore best-effort cleanup errors.
    }
}

const _tests = [];

export function test(name, fn) {
    _tests.push({name, fn});
}

export function assert(cond, message = 'assertion failed') {
    if (!cond)
        throw new Error(message);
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

export function eq(actual, expected, message = '') {
    if (!_same(actual, expected))
        throw new Error(`${message} expected ${_fmt(expected)}, got ${_fmt(actual)}`.trim());
}

export function sleep(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

export async function waitFor(cond, ms = 3000, what = 'condition') {
    const end = GLib.get_monotonic_time() + ms * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > end)
            throw new Error(`timed out waiting for ${what}`);
        await sleep(5);
    }
}

export async function run(label, {setup, teardown} = {}) {
    let failed = 0;
    for (const {name, fn} of _tests) {
        let ctx;
        let ok = true;
        let setupOk = false;
        try {
            ctx = setup ? await setup() : undefined;
            setupOk = true;
            await fn(ctx);
        } catch (e) {
            ok = false;
            print(`FAIL ${label}: ${name}\n     ${e.message}\n${e.stack ?? ''}`);
        }
        if (teardown && setupOk) {
            try {
                await teardown(ctx);
            } catch (e) {
                ok = false;
                print(`FAIL ${label}: ${name} (teardown) ${e.message}`);
            }
        }
        if (ok)
            print(`ok   ${label}: ${name}`);
        else
            failed++;
    }
    _cleanup();
    print(`${label}: ${_tests.length - failed} passed, ${failed} failed`);
    System.exit(failed > 0 ? 1 : 0);
}
