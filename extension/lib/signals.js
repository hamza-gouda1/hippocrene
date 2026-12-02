// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

/**
 * Wraps a method call on `owner` so `detach()` drops the reference immediately,
 * preventing SpiderMonkey JIT inline caches from pinning destroyed instances.
 */
export function detachable(owner, method, fallback = null) {
    const fn = (...args) => (owner ? owner[method](...args) : fallback);
    fn.detach = () => {
        owner = null;
    };
    return fn;
}

/**
 * Closure-free replacement for GJS EventEmitter.prototype.emit/connect/disconnect.
 * Keeps `.map()` / `.filter()` closures out of hot signal emission paths so
 * SpiderMonkey CacheIR inline caches never retain disconnected emitters.
 */
export class Emitter extends EventEmitter {
    _addListener(name, callback, after) {
        if (typeof callback !== 'function')
            throw new Error('Callback must be a function');
        this._signalListeners ??= new Map();
        this._signalListenersByName ??= new Map();
        this._nextSignalId ??= 1;

        const id = this._nextSignalId++;
        const entry = {id, name, callback, after, disconnected: false};
        this._signalListeners.set(id, entry);

        let list = this._signalListenersByName.get(name);
        if (!list) {
            list = [];
            this._signalListenersByName.set(name, list);
        }
        list.push(entry);
        return id;
    }

    connect(name, callback) {
        return this._addListener(name, callback, false);
    }

    connectAfter(name, callback) {
        return this._addListener(name, callback, true);
    }

    disconnect(id) {
        const entry = this._signalListeners?.get(id);
        if (!entry)
            throw new Error(`No signal connection ${id} found`);
        if (entry.disconnected)
            throw new Error(`Signal handler id ${id} already disconnected`);

        entry.disconnected = true;
        this._signalListeners.delete(id);

        const list = this._signalListenersByName?.get(entry.name);
        if (!list)
            return;
        const idx = list.indexOf(entry);
        if (idx !== -1)
            list.splice(idx, 1);
        if (list.length === 0)
            this._signalListenersByName.delete(entry.name);
    }

    disconnectAll() {
        if (!this._signalListeners)
            return;
        for (const entry of this._signalListeners.values())
            entry.disconnected = true;
        this._signalListeners.clear();
        this._signalListenersByName?.clear();
    }

    emit(name, ...args) {
        const list = this._signalListenersByName?.get(name);
        if (!list || list.length === 0)
            return;

        const snapshot = list.slice();
        const argArray = [this, ...args];
        let after = null;

        for (let i = 0; i < snapshot.length; i++) {
            const entry = snapshot[i];
            if (entry.disconnected)
                continue;
            if (entry.after) {
                after ??= [];
                after.push(entry);
                continue;
            }
            if (entry.callback.apply(null, argArray))
                return;
        }
        if (!after)
            return;
        for (let i = 0; i < after.length; i++) {
            const entry = after[i];
            if (entry.disconnected)
                continue;
            if (entry.callback.apply(null, argArray))
                return;
        }
    }
}

const SAFE_EMITTER_METHODS = [
    '_addListener', 'connect', 'connectAfter', 'disconnect', 'disconnectAll', 'emit',
];

/** Replaces GJS `_signals.js` methods on `proto` (e.g. `PopupMenu` subclasses). */
export function installSafeEmitter(proto) {
    for (let i = 0; i < SAFE_EMITTER_METHODS.length; i++) {
        const name = SAFE_EMITTER_METHODS[i];
        proto[name] = Emitter.prototype[name];
    }
}
