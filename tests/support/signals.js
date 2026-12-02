// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Stand-in for resource:///org/gnome/shell/misc/signals.js, which only exists
// inside the Shell. It covers the part of the API the extension uses.

export class EventEmitter {
    connect(name, callback) {
        if (!this._signals)
            this._signals = new Map();
        if (!this._nextId)
            this._nextId = 1;
        const id = this._nextId++;
        if (!this._signals.has(name))
            this._signals.set(name, new Map());
        this._signals.get(name).set(id, callback);
        return id;
    }

    disconnect(id) {
        for (const handlers of this._signals?.values() ?? [])
            if (handlers.delete(id))
                return;
        // The Shell throws here too, and code that relies on silence breaks there.
        throw new Error(`No signal connection ${id} found`);
    }

    disconnectAll() {
        this._signals?.clear();
    }

    emit(name, ...args) {
        const handlers = this._signals?.get(name);
        if (!handlers)
            return;
        for (const callback of [...handlers.values()])
            callback(this, ...args);
    }
}
