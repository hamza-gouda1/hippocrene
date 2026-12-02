// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Emitter} from './signals.js';

import {
    LOOP_MODES, clampPosition, isIgnoredBusName, isObjectPath, parseCan,
    parseLoop, parseMetadata, parsePosition, parseRate, parseRoot,
    parseShuffle, parseStatus, parseVolume,
} from './mprisLogic.js';

const NAMESPACE = 'org.mpris.MediaPlayer2';
const PATH = '/org/mpris/MediaPlayer2';
const IFACE_ROOT = 'org.mpris.MediaPlayer2';
const IFACE_PLAYER = 'org.mpris.MediaPlayer2.Player';
const IFACE_PROPS = 'org.freedesktop.DBus.Properties';
const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const TIMEOUT_MS = 3000;
const MAX_RELOADS = 2;

function _isCancelled(error) {
    return error instanceof GLib.Error &&
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// GJS warns whenever recursiveUnpack() converts an int64/uint64 outside the
// safe JS integer range. Reading those types as BigInt avoids the warning.
function _safeUnpack(variant) {
    if (!(variant instanceof GLib.Variant))
        return variant;
    const type = variant.get_type_string();
    if (type === 'v')
        return _safeUnpack(variant.get_variant());
    if (type === 't' || type === 'x') {
        const bi = BigInt(variant.print(false));
        return bi >= -BigInt(Number.MAX_SAFE_INTEGER) &&
            bi <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bi) : bi;
    }
    if (type.startsWith('a{')) {
        const out = {};
        const n = variant.n_children();
        for (let i = 0; i < n; i++) {
            const entry = variant.get_child_value(i);
            const k = _safeUnpack(entry.get_child_value(0));
            out[k] = _safeUnpack(entry.get_child_value(1));
        }
        return out;
    }
    if (type.startsWith('a') || type.startsWith('(')) {
        if (type === 'ay' || type === 'as' || type === 'ao')
            return variant.deepUnpack();
        const out = [];
        const n = variant.n_children();
        for (let i = 0; i < n; i++)
            out.push(_safeUnpack(variant.get_child_value(i)));
        return out;
    }
    return variant.unpack();
}

function _call(connection, dest, path, iface, method, params, cancellable) {
    return new Promise((resolve, reject) => {
        connection.call(dest, path, iface, method, params, null,
            Gio.DBusCallFlags.NONE, TIMEOUT_MS, cancellable, (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export class MprisPlayer extends Emitter {
    constructor({connection, busName, owner}) {
        super();
        this._connection = connection;
        this._cancellable = new Gio.Cancellable();
        this._subscriptions = [];
        this._idleId = 0;
        this._destroyed = false;
        this._loading = true;
        this._dirty = false;
        this._refetching = new Map();
        this._root = {};
        this._props = {};
        this._signature = '';

        this.id = busName;
        this.owner = owner;
        this._derive();
    }

    get destroyed() {
        return this._destroyed;
    }

    _derive() {
        const root = parseRoot(this._root);
        this.identity = root.identity;
        this.desktopEntry = root.desktopEntry;
        this.status = parseStatus(this._props.PlaybackStatus);
        this.track = parseMetadata(this._props.Metadata);
        this.can = parseCan(this._props, this._root);
        this.shuffle = parseShuffle(this._props.Shuffle);
        this.loop = parseLoop(this._props.LoopStatus);
        this.volume = parseVolume(this._props.Volume);
        this.rate = parseRate(this._props.Rate);
    }

    _snapshot() {
        return JSON.stringify([
            this.identity, this.desktopEntry, this.status, this.track,
            this.can, this.shuffle, this.loop, this.volume, this.rate,
        ]);
    }

    // Subscribing before the first read means no change can slip in between.
    async load() {
        this._subscribe();
        for (let i = 0; i <= MAX_RELOADS; i++) {
            this._dirty = false;
            const ok = await this._fetchAll();
            if (!ok || this._destroyed)
                return false;
            if (!this._dirty)
                break;
        }
        this._loading = false;
        this._signature = this._snapshot();
        return true;
    }

    _subscribe() {
        const sub = (iface, signal, cb) => {
            this._subscriptions.push(this._connection.signal_subscribe(
                this.owner, iface, signal, PATH, null,
                Gio.DBusSignalFlags.NONE, cb));
        };
        sub(IFACE_PROPS, 'PropertiesChanged',
            (c, s, p, i, n, params) => this._onPropertiesChanged(params));
        sub(IFACE_PLAYER, 'Seeked', (c, s, p, i, n, params) => {
            if (this._destroyed)
                return;
            let value = null;
            try {
                value = parsePosition(_safeUnpack(params)[0]);
            } catch (e) {
                // Malformed signal: ignore it.
            }
            if (value !== null)
                this.emit('seeked', value);
        });
    }

    async _getAll(iface) {
        const reply = await _call(this._connection, this.owner, PATH,
            IFACE_PROPS, 'GetAll', new GLib.Variant('(s)', [iface]),
            this._cancellable);
        const [props] = _safeUnpack(reply);
        return props !== null && typeof props === 'object' ? props : {};
    }

    async _fetchAll() {
        try {
            const [props, root] = await Promise.all([
                this._getAll(IFACE_PLAYER),
                this._getAll(IFACE_ROOT).catch(e => {
                    if (_isCancelled(e))
                        throw e;
                    return {};
                }),
            ]);
            if (this._destroyed)
                return false;
            this._props = props;
            this._root = root;
            this._derive();
            return true;
        } catch (e) {
            return false;
        }
    }

    _onPropertiesChanged(params) {
        if (this._destroyed)
            return;
        if (this._loading) {
            this._dirty = true;
            return;
        }
        let iface, changed, invalidated;
        try {
            [iface, changed, invalidated] = _safeUnpack(params);
        } catch (e) {
            return;
        }
        if (iface !== IFACE_PLAYER && iface !== IFACE_ROOT)
            return;
        const target = iface === IFACE_PLAYER ? this._props : this._root;
        const activeRefetch = this._refetching.get(iface);
        if (changed !== null && typeof changed === 'object') {
            Object.assign(target, changed);
            if (activeRefetch) {
                for (const [k, v] of Object.entries(changed))
                    activeRefetch.overlays.set(k, v);
            }
        }
        this._derive();
        this._queueChanged();

        if (Array.isArray(invalidated) && invalidated.length > 0) {
            if (activeRefetch) {
                for (const key of invalidated)
                    activeRefetch.overlays.delete(key);
                activeRefetch.dirty = true;
            } else {
                this._refetch(iface);
            }
        }
    }

    // An invalidated property has no value in the signal, so ask for it without
    // losing newer PropertiesChanged updates that arrive while GetAll is running.
    async _refetch(iface) {
        const state = {dirty: true, overlays: new Map()};
        this._refetching.set(iface, state);
        try {
            for (let i = 0; i <= MAX_RELOADS; i++) {
                if (!state.dirty || this._destroyed)
                    break;
                state.dirty = false;
                state.overlays.clear();
                const props = await this._getAll(iface);
                if (this._destroyed)
                    return;
                const merged = {...props};
                for (const [k, v] of state.overlays)
                    merged[k] = v;
                if (iface === IFACE_PLAYER)
                    this._props = merged;
                else
                    this._root = merged;
                this._derive();
                this._queueChanged();
            }
        } catch (e) {
            // The player is going away or is not answering.
        } finally {
            if (this._refetching.get(iface) === state)
                this._refetching.delete(iface);
        }
    }

    _queueChanged() {
        if (this._idleId || this._destroyed)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const snapshot = this._snapshot();
            if (snapshot !== this._signature) {
                this._signature = snapshot;
                this.emit('changed');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    async _invoke(iface, method, params) {
        if (this._destroyed)
            return null;
        try {
            return await _call(this._connection, this.owner, PATH, iface,
                method, params, this._cancellable);
        } catch (e) {
            return null;
        }
    }

    async _simple(iface, method, params = null) {
        return (await this._invoke(iface, method, params)) !== null;
    }

    async _set(prop, signature, value) {
        const params = new GLib.Variant('(ssv)',
            [IFACE_PLAYER, prop, new GLib.Variant(signature, value)]);
        return this._simple(IFACE_PROPS, 'Set', params);
    }

    playPause() {
        return this._simple(IFACE_PLAYER, 'PlayPause');
    }

    next() {
        return this._simple(IFACE_PLAYER, 'Next');
    }

    previous() {
        return this._simple(IFACE_PLAYER, 'Previous');
    }

    raise() {
        return this._simple(IFACE_ROOT, 'Raise');
    }

    seekBy(us) {
        if (typeof us !== 'number' || !Number.isFinite(us))
            return Promise.resolve(false);
        const offset = Math.max(-Number.MAX_SAFE_INTEGER,
            Math.min(Math.trunc(us), Number.MAX_SAFE_INTEGER));
        return this._simple(IFACE_PLAYER, 'Seek',
            new GLib.Variant('(x)', [offset]));
    }

    async setPosition(us) {
        const trackId = this.track.trackId;
        const position = clampPosition(us, this.track.lengthUs);
        if (!isObjectPath(trackId) || !GLib.Variant.is_object_path(trackId) || position === null)
            return false;
        const ok = await this._simple(IFACE_PLAYER, 'SetPosition',
            new GLib.Variant('(ox)', [trackId, position]));
        // The player ignores a stale track ID, so a changed track means the
        // seek did not happen.
        return ok && !this._destroyed && this.track.trackId === trackId;
    }

    setShuffle(value) {
        if (typeof value !== 'boolean' || this.shuffle === null)
            return Promise.resolve(false);
        return this._set('Shuffle', 'b', value);
    }

    setLoop(mode) {
        if (!LOOP_MODES.includes(mode) || this.loop === null)
            return Promise.resolve(false);
        return this._set('LoopStatus', 's', mode);
    }

    setVolume(value) {
        if (typeof value !== 'number' || !Number.isFinite(value) ||
            this.volume === null)
            return Promise.resolve(false);
        return this._set('Volume', 'd', Math.min(Math.max(value, 0), 1));
    }

    async getPosition() {
        const reply = await this._invoke(IFACE_PROPS, 'Get',
            new GLib.Variant('(ss)', [IFACE_PLAYER, 'Position']));
        if (!reply)
            return null;
        try {
            return parsePosition(_safeUnpack(reply)[0]);
        } catch (e) {
            return null;
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        for (const id of this._subscriptions)
            this._connection.signal_unsubscribe(id);
        this._subscriptions = [];
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        this.disconnectAll();
    }
}

export class MprisWatcher extends Emitter {
    constructor({connection}) {
        super();
        this._connection = connection;
        this._cancellable = new Gio.Cancellable();
        this._players = new Map();
        this._loads = new Map();
        this._subscription = 0;
        this._started = false;
        this._destroyed = false;
    }

    get players() {
        return [...this._players.values()];
    }

    start() {
        if (this._started || this._destroyed)
            return;
        this._started = true;
        // Subscribe first: a player that appears while the name list is in
        // flight is then seen by the signal instead of being missed.
        this._subscription = this._connection.signal_subscribe(
            DBUS_NAME, DBUS_NAME, 'NameOwnerChanged', DBUS_PATH, NAMESPACE,
            Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
            (c, s, p, i, n, params) => this._onNameOwnerChanged(params));
        this._listNames();
    }

    async _listNames() {
        try {
            const reply = await _call(this._connection, DBUS_NAME, DBUS_PATH,
                DBUS_NAME, 'ListNames', null, this._cancellable);
            if (this._destroyed)
                return;
            const [names] = reply.recursiveUnpack();
            for (const name of names)
                this._consider(name, null);
        } catch (e) {
            if (!_isCancelled(e))
                console.warn(`Hippocrene: listing bus names failed: ${e.message}`);
        }
    }

    _isPlayerName(name) {
        return typeof name === 'string' &&
            name.startsWith(`${NAMESPACE}.`) && !isIgnoredBusName(name);
    }

    _onNameOwnerChanged(params) {
        if (this._destroyed)
            return;
        let name, oldOwner, newOwner;
        try {
            [name, oldOwner, newOwner] = params.recursiveUnpack();
        } catch (e) {
            return;
        }
        if (!this._isPlayerName(name))
            return;
        if (oldOwner)
            this._drop(name);
        if (newOwner)
            this._consider(name, newOwner);
    }

    // Both the signal and the name list can report the same player, and a
    // restart reports a new owner for a known name.
    _consider(name, owner) {
        if (this._destroyed || !this._isPlayerName(name))
            return;
        const known = this._players.get(name);
        if (known) {
            if (!owner || known.owner === owner)
                return;
            this._drop(name);
        }
        const load = this._loads.get(name);
        if (load) {
            if (!owner || !load.owner || load.owner === owner) {
                load.owner = load.owner ?? owner;
                return;
            }
            this._drop(name);
        }
        this._load(name, owner);
    }

    async _load(name, hint) {
        const load = {owner: hint, cancellable: new Gio.Cancellable(), player: null};
        this._loads.set(name, load);
        const stale = () => this._destroyed || this._loads.get(name) !== load;

        let player = null;
        try {
            let owner = load.owner;
            if (!owner) {
                const reply = await _call(this._connection, DBUS_NAME,
                    DBUS_PATH, DBUS_NAME, 'GetNameOwner',
                    new GLib.Variant('(s)', [name]), load.cancellable);
                owner = load.owner ?? reply.recursiveUnpack()[0];
                load.owner = owner;
            }
            if (stale())
                return;
            player = new MprisPlayer({connection: this._connection, busName: name, owner});
            load.player = player;
            const ok = await player.load();
            if (stale() || !ok) {
                player.destroy();
                if (!stale())
                    this._loads.delete(name);
                return;
            }
        } catch (e) {
            player?.destroy();
            if (!stale())
                this._loads.delete(name);
            return;
        }

        this._loads.delete(name);
        this._players.set(name, player);
        this.emit('player-added', player);
    }

    _drop(name) {
        const load = this._loads.get(name);
        if (load) {
            this._loads.delete(name);
            load.cancellable.cancel();
            load.player?.destroy();
        }
        const player = this._players.get(name);
        if (player) {
            this._players.delete(name);
            this.emit('player-removed', player);
            player.destroy();
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        if (this._subscription) {
            this._connection.signal_unsubscribe(this._subscription);
            this._subscription = 0;
        }
        for (const load of this._loads.values()) {
            load.cancellable.cancel();
            load.player?.destroy();
        }
        this._loads.clear();
        for (const player of this._players.values())
            player.destroy();
        this._players.clear();
        this._connection = null;
        this.disconnectAll();
    }
}
