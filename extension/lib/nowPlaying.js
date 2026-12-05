// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import {Emitter, detachable} from './signals.js';

import {
    PositionClock, Throttle, artKey, buildCan, nextLoop, subtitleOf, titleOf,
    trackKey,
} from './nowPlayingLogic.js';

const VOLUME_INTERVAL_MS = 33;
// A track change this soon after previous() is shown as going backwards.
const BACK_WINDOW_US = 3e6;
const ART_RETRY_COOLDOWN_US = 5e6;
// A cover that fails to load is tried again on its own this many times, after
// these delays, so a short network drop does not leave the track without one.
const ART_RETRY_MS = [2000, 8000, 30000];
const NO_TRACK = Object.freeze({
    trackId: '', title: '', artist: '', album: '', artUrl: '', url: '', lengthUs: 0,
});

function _clamp01(value) {
    return Math.min(Math.max(value, 0), 1);
}

const _monotonicNow = () => GLib.get_monotonic_time();

export class NowPlaying extends Emitter {
    /**
     * @param {object} [options.network] a Gio.NetworkMonitor: a failed cover is
     *   tried again when the network comes back
     * @param {number[]} [options.artRetryMs] delays of the automatic cover retries
     */
    constructor({sources, mixer, artwork, coverSize = 296,
        now = _monotonicNow, network = null, artRetryMs = ART_RETRY_MS}) {
        super();
        this._sources = sources;
        this._mixer = mixer;
        this._artwork = artwork ?? null;
        this._coverSize = coverSize;
        this._now = now;
        this._destroyed = false;
        this._clock = new PositionClock();
        this._throttle = new Throttle(VOLUME_INTERVAL_MS);
        this._volumeIds = [];
        this._volumeValue = 0;
        this._volumeTimer = 0;
        this._idleId = 0;
        this._signature = '';
        this._player = null;
        this._playerIds = [];
        this._entry = null;
        this._trackKey = '';
        this._playing = false;
        this._rate = 1;
        this._track = NO_TRACK;
        this._can = buildCan(null);
        this._posToken = 0;
        this._artToken = 0;
        this._artKey = null;
        this._artFailedKey = null;
        this._artFailedAt = -Infinity;
        this._artRetryMs = artRetryMs;
        this._artRetries = 0;
        this._artRetryId = 0;
        this._network = network;
        this._networkId = 0;
        this._cover = null;
        this._coverId = 0;
        this._direction = 1;
        this._backAt = -Infinity;

        const onSourcesChanged = detachable(this, '_update');
        const onMixerChanged = detachable(this, '_update');
        this._ids = [
            [sources, sources.connect('changed', onSourcesChanged), onSourcesChanged],
            [mixer, mixer.connect('changed', onMixerChanged), onMixerChanged],
        ];
        this._update();
        this._signature = this._snapshot();
    }

    get entry() {
        return this._entry;
    }

    get player() {
        return this._player;
    }

    get track() {
        return this._track;
    }

    get playing() {
        return this._playing;
    }

    get title() {
        return titleOf(this._track, this._entry);
    }

    get subtitle() {
        return this._entry ? subtitleOf(this._track) : '';
    }

    get lengthUs() {
        return this._track.lengthUs > 0 ? this._track.lengthUs : 0;
    }

    get can() {
        return this._can;
    }

    get shuffle() {
        return this._can.shuffle ? this._player.shuffle : null;
    }

    get loop() {
        return this._can.loop ? this._player.loop : null;
    }

    get rate() {
        return this._rate;
    }

    get cover() {
        return this._cover;
    }

    get direction() {
        return this._direction;
    }

    _streams() {
        const ids = this._entry?.streamIds;
        if (this._destroyed || !this._mixer || !ids || ids.length === 0)
            return [];
        return this._mixer.streams.filter(s => ids.includes(s.id));
    }

    get volume() {
        if (this._destroyed)
            return null;
        if (this._throttle.pending)
            return this._volumeValue;
        return this._streams()[0]?.volume ?? null;
    }

    get muted() {
        const streams = this._streams();
        return streams.length > 0 && streams.every(s => s.muted);
    }

    position() {
        if (this._destroyed || !this._now)
            return 0;
        return this._clock.read(this._now());
    }

    refreshPosition() {
        const player = this._player;
        if (this._destroyed || !player || typeof player.getPosition !== 'function')
            return Promise.resolve(false);
        const token = ++this._posToken;
        const sent = this._now();
        let reply;
        try {
            reply = Promise.resolve(player.getPosition());
        } catch (e) {
            return Promise.resolve(false);
        }
        return reply.catch(() => null).then(us => {
            if (this._destroyed || token !== this._posToken ||
                player !== this._player || typeof us !== 'number' ||
                !Number.isFinite(us))
                return false;
            // The player read it somewhere between asking and answering.
            this._sync(us, (sent + this._now()) / 2, false);
            this.emit('seeked', us);
            return true;
        });
    }

    // Every change to the clock makes a reply that is still on its way stale.
    _sync(us, at, invalidate = true) {
        if (invalidate)
            this._posToken++;
        this._clock.sync(us, at, this._playing, this._rate);
    }

    togglePlay() {
        const can = this._can;
        if (this._destroyed || !this._player || !(this._playing ? can.pause : can.play))
            return;
        Promise.resolve(this._player.playPause()).catch(() => {});
    }

    next() {
        if (this._destroyed || !this._can.next)
            return;
        this._backAt = -Infinity;
        Promise.resolve(this._player.next()).catch(() => {});
    }

    previous() {
        if (this._destroyed || !this._can.previous)
            return;
        this._backAt = this._now();
        Promise.resolve(this._player.previous()).catch(() => {});
    }

    seekTo(us) {
        if (this._destroyed || !this._can.seek || typeof us !== 'number' ||
            !Number.isFinite(us))
            return;
        const player = this._player;
        const target = this._limit(us);
        this._sync(target, this._now());
        this.emit('seeked', target);
        Promise.resolve(player.setPosition(target)).catch(() => false).then(ok => {
            if (!ok && !this._destroyed && player === this._player)
                this.refreshPosition();
        });
    }

    seekBy(us) {
        if (this._destroyed || !this._can.seek || typeof us !== 'number' ||
            !Number.isFinite(us))
            return;
        const player = this._player;
        const target = this._limit(this.position() + us);
        this._sync(target, this._now());
        this.emit('seeked', target);
        Promise.resolve(player.seekBy(us)).catch(() => false).then(ok => {
            if (!ok && !this._destroyed && player === this._player)
                this.refreshPosition();
        });
    }

    _limit(us) {
        const length = this.lengthUs;
        return Math.max(length > 0 ? Math.min(us, length) : us, 0);
    }

    toggleShuffle() {
        if (this._destroyed || !this._can.shuffle)
            return;
        Promise.resolve(this._player.setShuffle(!this._player.shuffle)).catch(() => {});
    }

    cycleLoop() {
        if (this._destroyed || !this._can.loop)
            return;
        Promise.resolve(this._player.setLoop(nextLoop(this._player.loop))).catch(() => {});
    }

    raise() {
        if (this._destroyed || !this._can.raise)
            return;
        Promise.resolve(this._player.raise()).catch(() => {});
    }

    // Moving a slider up from silence is a request to hear something, but
    // moving it down never mutes, so a muted app stays as it was.
    setVolume(value) {
        if (this._destroyed || typeof value !== 'number' || !Number.isFinite(value))
            return;
        const ids = this._entry?.streamIds ?? [];
        if (ids.length === 0)
            return;
        const v = _clamp01(value);
        if (v > 0) {
            for (const stream of this._streams()) {
                if (stream.muted)
                    this._mixer.setMuted(stream.id, false);
            }
        }
        const nowMs = this._now() / 1000;
        const send = this._throttle.offer(v, nowMs);
        if (send !== null) {
            this._pushVolume(ids, send);
            return;
        }
        this._volumeIds = ids;
        this._volumeValue = v;
        this._armVolumeTimer(nowMs);
    }

    _pushVolume(ids, value) {
        for (const id of ids)
            this._mixer.setVolume(id, value);
    }

    _armVolumeTimer(nowMs) {
        if (this._volumeTimer)
            return;
        const wait = Math.max(Math.ceil(this._throttle.remaining(nowMs)), 1);
        this._volumeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._volumeTimer = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const at = this._now() / 1000;
            const value = this._throttle.take(at);
            if (value !== null) {
                this._pushVolume(this._volumeIds, value);
                this._queueChanged();
            } else if (this._throttle.pending) {
                this._armVolumeTimer(at);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // The last value a user dragged to must reach the streams it was meant
    // for, even if the active app changes or the model ends first.
    _flushVolume() {
        if (this._volumeTimer) {
            GLib.source_remove(this._volumeTimer);
            this._volumeTimer = 0;
        }
        const value = this._throttle.flush(this._now() / 1000);
        if (value !== null)
            this._pushVolume(this._volumeIds, value);
    }

    toggleMute() {
        if (this._destroyed)
            return;
        const streams = this._streams();
        if (streams.length === 0)
            return;
        const mute = !streams.every(s => s.muted);
        for (const stream of streams)
            this._mixer.setMuted(stream.id, mute);
    }

    _onPlayerSeeked(player, us) {
        if (this._destroyed || player !== this._player ||
            typeof us !== 'number' || !Number.isFinite(us))
            return;
        this._sync(us, this._now());
        this.emit('seeked', us);
    }

    _bindPlayer(player) {
        // A player that quit has already dropped its listeners, and the Shell
        // throws if they are removed again.
        const prev = this._player;
        for (const {id, fn} of this._playerIds) {
            fn.detach();
            if (prev && !prev.destroyed)
                prev.disconnect(id);
        }
        this._playerIds = [];
        this._player = player;
        if (!player)
            return;
        const onChanged = detachable(this, '_update');
        const onSeeked = detachable(this, '_onPlayerSeeked');
        this._playerIds = [
            {id: player.connect('changed', onChanged), fn: onChanged},
            {id: player.connect('seeked', onSeeked), fn: onSeeked},
        ];
    }

    _update() {
        if (this._destroyed)
            return;
        const entry = this._sources.active ?? null;
        const player = entry ? this._sources.playerFor(entry) ?? null : null;
        const entryChanged = (entry?.key ?? null) !== (this._entry?.key ?? null);
        if (entryChanged && this._throttle.pending)
            this._flushVolume();
        if (player !== this._player)
            this._bindPlayer(player);
        this._entry = entry;

        const track = player?.track ?? NO_TRACK;
        const playing = !entry ? false : player
            ? player.status === 'Playing'
            : entry.playing === true;
        const rate = typeof player?.rate === 'number' &&
            Number.isFinite(player.rate) && player.rate > 0 ? player.rate : 1;
        const key = entry ? trackKey(player?.id, track) : '';
        const trackChanged = key !== this._trackKey || entryChanged;
        const at = this._now();
        const estimate = this._clock.read(at);

        this._track = track;
        this._clock.setLength(track.lengthUs);
        this._can = buildCan(player, this._streams()[0]?.volume ?? null);
        const was = this._playing;
        const wasRate = this._rate;
        this._playing = playing;
        this._rate = rate;

        if (trackChanged) {
            this._trackKey = key;
            this._direction = at - this._backAt < BACK_WINDOW_US ? -1 : 1;
            this._backAt = -Infinity;
            this._sync(0, at);
            this.refreshPosition();
        } else if (playing !== was || rate !== wasRate) {
            this._sync(estimate, at);
            this.refreshPosition();
        }
        this._updateArt(player, track, {trackChanged});
        this._queueChanged();
    }

    /** Retries a failed artwork load when the card opens or the network returns. */
    retryArtwork() {
        if (this._destroyed || this._now() - this._artFailedAt < ART_RETRY_COOLDOWN_US)
            return;
        this._retryArt();
    }

    // Listens only while a cover is missing, so nothing runs in the usual case.
    _watchNetwork(on) {
        if (on && !this._networkId && this._network) {
            this._networkId = this._network.connect('network-changed', (_m, available) => {
                if (available)
                    this.retryArtwork();
            });
        } else if (!on && this._networkId) {
            this._network.disconnect(this._networkId);
            this._networkId = 0;
        }
    }

    _retryArt() {
        if (this._destroyed || !this._player || !this._artwork ||
            this._cover !== null || !this._track.artUrl)
            return;
        if (this._artFailedKey === null || this._artFailedKey !== this._artKey)
            return;
        this._artKey = null;
        this._artFailedKey = null;
        this._updateArt(this._player, this._track, {trackChanged: true, retry: true});
    }

    _scheduleArtRetry() {
        if (this._artRetryId || this._artRetries >= this._artRetryMs.length)
            return;
        const delay = this._artRetryMs[this._artRetries++];
        this._artRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._artRetryId = 0;
            this._retryArt();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearArtRetry() {
        if (this._artRetryId) {
            GLib.source_remove(this._artRetryId);
            this._artRetryId = 0;
        }
    }

    // The old cover stays until the new one arrives or fails, so the two can
    // melt into each other. Only a track with no artwork at all clears it early.
    _updateArt(player, track, {trackChanged = false, retry = false} = {}) {
        const key = player ? artKey(track.artUrl, this._coverSize) : null;
        if (!trackChanged && key === null && player && this._cover !== null)
            return;
        if (key === this._artKey)
            return;
        this._clearArtRetry();
        if (!retry) {
            this._artRetries = 0;
            this._watchNetwork(false);
        }
        this._artKey = key;
        this._artFailedKey = null;
        const token = ++this._artToken;
        if (key === null || !this._artwork) {
            this._setCover(null);
            return;
        }
        let load;
        try {
            load = Promise.resolve(this._artwork.load(track.artUrl, this._coverSize));
        } catch (e) {
            load = Promise.resolve(null);
        }
        load.catch(() => null).then(result => {
            if (this._destroyed || token !== this._artToken)
                return;
            if (result?.pixbuf) {
                this._artFailedKey = null;
                this._watchNetwork(false);
                this._setCover(result);
            } else {
                this._artFailedKey = key;
                this._artFailedAt = this._now();
                this._setCover(null);
                this._scheduleArtRetry();
                this._watchNetwork(true);
            }
        });
    }

    _setCover(cover) {
        if (cover === this._cover)
            return;
        this._cover = cover;
        this._coverId++;
        this.emit('cover-changed');
        this._queueChanged();
    }

    _snapshot() {
        return JSON.stringify([
            this._entry?.key ?? null, this._entry?.name ?? null, this.title,
            this.subtitle, this._track.trackId, this._track.url,
            this._playing, this._rate, this.lengthUs, this._can, this.shuffle,
            this.loop, this.volume, this.muted, this._direction, this._coverId,
        ]);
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

    destroy() {
        if (this._destroyed)
            return;
        try {
            this._flushVolume();
        } catch (e) {
            // The mixer may already be gone.
        }
        this._destroyed = true;
        this._posToken++;
        this._artToken++;
        this._artKey = null;
        this._artFailedKey = null;
        this._clearArtRetry();
        this._watchNetwork(false);
        this._network = null;
        for (const [owner, id, fn] of this._ids) {
            fn?.detach();
            owner.disconnect(id);
        }
        this._ids = [];
        this._bindPlayer(null);
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        this._cover = null;
        this._entry = null;
        this._sources = null;
        this._mixer = null;
        this._artwork = null;
        this._now = null;
        this.disconnectAll();
    }
}
