// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import {Emitter, detachable} from './signals.js';

import {mergeSources, pickActive} from './sourcesLogic.js';

// Callbacks given to array methods must not capture `this`: the engine's
// inline caches can keep the last one alive after disable, and with it Sources.
const _isPlaying = player => player.status === 'Playing';
const _playingPair = entry => [entry.key, entry.playing];

export class Sources extends Emitter {
    constructor({watcher, mixer}) {
        super();
        this._watcher = watcher;
        this._mixer = mixer;
        this._destroyed = false;
        this._idleId = 0;
        this._refreshId = 0;
        this._entries = [];
        this._active = null;
        this._manualKey = null;
        this._mediaPlaying = false;
        this._playing = new Map();
        this._signature = '';
        this._playerIds = new Map();

        const onAdded = detachable(this, '_onPlayerAdded');
        const onRemoved = detachable(this, '_onPlayerRemoved');
        const onMixer = detachable(this, '_refreshSoon');
        this._detachables = [onAdded, onRemoved, onMixer];
        this._watcherIds = [
            watcher.connect('player-added', onAdded),
            watcher.connect('player-removed', onRemoved),
        ];
        this._mixerId = mixer.connect('changed', onMixer);
        for (const player of watcher.players)
            this._watch(player);
        this._refresh(false);
        this._signature = this._snapshot();
    }

    _onPlayerAdded(_watcher, player) {
        this._watch(player);
        this._refresh();
    }

    _onPlayerRemoved(_watcher, player) {
        this._unwatch(player);
        this._refresh();
    }

    get entries() {
        return this._entries;
    }

    get active() {
        return this._active;
    }

    playerFor(entry) {
        if (this._destroyed || !this._watcher || !entry || entry.playerId == null)
            return null;
        return this._watcher.players.find(p => p.id === entry.playerId) ?? null;
    }

    // Returns false when no such entry exists. A null key clears the choice.
    select(key) {
        if (this._destroyed)
            return false;
        if (key == null) {
            this._manualKey = null;
        } else {
            if (!this._entries.some(e => e.key === key))
                return false;
            this._manualKey = key;
        }
        this._refresh();
        return true;
    }

    _watch(player) {
        if (this._playerIds.has(player))
            return;
        const fn = detachable(this, '_refreshSoon');
        this._playerIds.set(player, {id: player.connect('changed', fn), fn});
    }

    _unwatch(player) {
        const entry = this._playerIds.get(player);
        if (entry === undefined)
            return;
        entry.fn.detach();
        if (!player.destroyed)
            player.disconnect(entry.id);
        this._playerIds.delete(player);
    }

    // A player pausing and the output going idle arrive as separate events.
    // Looking once after both have landed avoids a flicker to another entry.
    _refreshSoon() {
        if (this._refreshId || this._destroyed)
            return;
        this._refreshId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._refreshId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            if (this._idleId) {
                GLib.source_remove(this._idleId);
                this._idleId = 0;
            }
            this._refresh(false);
            this._emitIfChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    _snapshot() {
        return JSON.stringify([this._entries, this._active?.key ?? null,
            this._manualKey]);
    }

    _refresh(notify = true) {
        if (this._destroyed)
            return;
        const mediaPlaying = this._watcher.players.some(_isPlaying);
        if (this._mediaPlaying && !mediaPlaying)
            this._mixer.restartOutputDelay();
        this._mediaPlaying = mediaPlaying;

        const entries = mergeSources(this._watcher.players, this._mixer.streams,
            this._mixer.outputRunning);
        const previousKey = this._active?.key ?? null;
        let active = null;

        if (this._manualKey !== null) {
            const manualKey = this._manualKey;
            const wasPlaying = this._playing;
            active = entries.find(e => e.key === manualKey) ?? null;
            // The choice ends when its entry goes away or another media entry
            // starts playing; an entry that was already playing does not count.
            const starter = entries.find(e => e.kind === 'media' &&
                e.key !== manualKey && e.playing &&
                wasPlaying.get(e.key) !== true);
            if (!active) {
                this._manualKey = null;
            } else if (starter) {
                this._manualKey = null;
                active = starter;
            }
        }
        if (!active && this._manualKey === null)
            active = pickActive(entries, previousKey);

        this._playing = new Map(entries.map(_playingPair));
        this._entries = entries;
        this._active = active;
        if (notify)
            this._queueChanged();
    }

    _emitIfChanged() {
        const snapshot = this._snapshot();
        if (snapshot !== this._signature) {
            this._signature = snapshot;
            this.emit('changed');
        }
    }

    _queueChanged() {
        if (this._idleId || this._destroyed)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            // A pending refresh will announce everything at once.
            if (!this._destroyed && !this._refreshId)
                this._emitIfChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        for (const fn of this._detachables ?? [])
            fn.detach();
        this._detachables = [];
        for (const id of this._watcherIds)
            this._watcher.disconnect(id);
        this._watcherIds = [];
        this._mixer.disconnect(this._mixerId);
        for (const player of [...this._playerIds.keys()])
            this._unwatch(player);
        for (const prop of ['_idleId', '_refreshId']) {
            if (this[prop])
                GLib.source_remove(this[prop]);
            this[prop] = 0;
        }
        this._entries = [];
        this._active = null;
        this._playing.clear();
        this._playerIds.clear();
        this._watcher = null;
        this._mixer = null;
        this.disconnectAll();
    }
}
