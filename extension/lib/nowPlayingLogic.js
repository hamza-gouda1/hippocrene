// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure: no GObject imports, runs under plain gjs.

const LOOP_ORDER = ['None', 'Playlist', 'Track'];

export const CARD_KEYS = Object.freeze({
    SPACE: 0x0020,
    KP_SPACE: 0xff80,
    AUDIO_PLAY: 0x1008ff14,
    AUDIO_PAUSE: 0x1008ff31,
});

/**
 * Decides what an open card should do with a keyboard event: toggle playback
 * on Space or hardware Play/Pause, consume safely when playback cannot be
 * toggled so focus controls never skip or seek on Space, or propagate.
 */
export function classifyCardKey({
    symbol,
    hasModifier = false,
    canPlay = false,
    canPause = false,
    playing = false,
} = {}) {
    if (hasModifier)
        return 'propagate';
    if (symbol === CARD_KEYS.SPACE || symbol === CARD_KEYS.KP_SPACE ||
        symbol === CARD_KEYS.AUDIO_PLAY || symbol === CARD_KEYS.AUDIO_PAUSE)
        return (playing ? canPause : canPlay) ? 'toggle-play' : 'consume';
    return 'propagate';
}

function _finite(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * MPRIS does not announce position changes, so the position is read once and
 * then estimated from the time that has passed. Times are in microseconds.
 */
export class PositionClock {
    constructor() {
        this._base = 0;
        this._at = 0;
        this._playing = false;
        this._rate = 1;
        this._length = 0;
    }

    /** Zero or a negative length means unknown. */
    setLength(lengthUs) {
        this._length = Math.max(_finite(lengthUs, 0), 0);
    }

    sync(us, nowUs, playing, rate = 1) {
        this._base = Math.max(_finite(us, 0), 0);
        this._at = _finite(nowUs, 0);
        this._playing = playing === true;
        const r = _finite(rate, 1);
        this._rate = r > 0 ? r : 1;
    }

    read(nowUs) {
        let us = this._base;
        if (this._playing)
            us += Math.max(_finite(nowUs, this._at) - this._at, 0) * this._rate;
        if (this._length > 0)
            us = Math.min(us, this._length);
        return Math.max(us, 0);
    }
}

/** `m:ss`, or `h:mm:ss` from one hour. Whole seconds, rounded down. */
export function formatTime(us) {
    const total = Math.floor(Math.max(_finite(us, 0), 0) / 1e6);
    const s = total % 60;
    const m = Math.floor(total / 60) % 60;
    const h = Math.floor(total / 3600);
    const ss = String(s).padStart(2, '0');
    if (h > 0)
        return `${h}:${String(m).padStart(2, '0')}:${ss}`;
    return `${m}:${ss}`;
}

/** Microseconds until the displayed second changes, never less than 20 ms. */
export function untilNextSecond(us, rate = 1) {
    const given = _finite(rate, 1);
    const r = given > 0 ? given : 1;
    const into = Math.max(_finite(us, 0), 0) % 1e6;
    return Math.max((1e6 - into) / r, 20000);
}

export function nextLoop(mode) {
    const i = Math.max(LOOP_ORDER.indexOf(mode), 0);
    return LOOP_ORDER[(i + 1) % LOOP_ORDER.length];
}

const CAN_KEYS = ['play', 'pause', 'next', 'previous', 'seek', 'raise', 'control'];

/**
 * Always returns every flag as a boolean, for any player or none. Nothing can
 * be done when the player does not allow control at all.
 */
export function buildCan(player, volume = null) {
    const raw = player?.can ?? {};
    const can = {};
    for (const key of CAN_KEYS)
        can[key] = raw[key] === true;
    // Raising a window does not control playback.
    const control = can.control;
    for (const key of CAN_KEYS) {
        if (key !== 'raise' && key !== 'control')
            can[key] = can[key] && control;
    }
    can.shuffle = control && player?.shuffle != null && typeof player.shuffle === 'boolean';
    can.loop = control && ['None', 'Track', 'Playlist'].includes(player?.loop);
    can.volume = typeof volume === 'number' && Number.isFinite(volume);
    return can;
}

/**
 * Which set of controls fits the source:
 * `full` has skip buttons, `seek` replaces them with jumps of 10 seconds,
 * `play` has only play and pause, `stream` is just mute and volume.
 */
export function controlMode(entry, can) {
    if (!entry || entry.kind !== 'media')
        return 'stream';
    if (can.next || can.previous)
        return 'full';
    if (can.seek)
        return 'seek';
    return can.play || can.pause ? 'play' : 'stream';
}

export function titleOf(track, entry) {
    const title = typeof track?.title === 'string' ? track.title.trim() : '';
    return title || (entry?.name ?? '');
}

export function subtitleOf(track) {
    const artist = typeof track?.artist === 'string' ? track.artist.trim() : '';
    const album = typeof track?.album === 'string' ? track.album.trim() : '';
    if (artist && album && artist !== album)
        return `${artist} · ${album}`;
    return artist || album;
}

/** Artwork is loaded once per URL and size, whatever else changes. */
export function artKey(url, size) {
    return typeof url === 'string' && url !== '' ? `${size}|${url}` : null;
}

export function trackKey(playerId, track) {
    return [playerId ?? '', track?.trackId ?? '', track?.url ?? '',
        track?.title ?? ''].join('\u0000');
}

/** `rgb(r, g, b)` for a palette colour with channels from 0 to 1. */
export function cssColor(color) {
    const c = Array.isArray(color) ? color : [1, 1, 1];
    const ch = i => Math.round(Math.min(Math.max(_finite(c[i], 1), 0), 1) * 255);
    return `rgb(${ch(0)}, ${ch(1)}, ${ch(2)})`;
}

/**
 * Lets a value through at most once per interval. A value held back is given
 * out by `take()` once it is due, so the last one is never lost. Times are in
 * milliseconds.
 */
export class Throttle {
    constructor(intervalMs) {
        this._interval = intervalMs;
        this._last = -Infinity;
        this._pending = null;
    }

    get pending() {
        return this._pending !== null;
    }

    /** Returns the value to send now, or null. */
    offer(value, nowMs) {
        if (nowMs - this._last >= this._interval) {
            this._last = nowMs;
            this._pending = null;
            return value;
        }
        this._pending = value;
        return null;
    }

    /** Milliseconds until the held value is due, or -1 when nothing is held. */
    remaining(nowMs) {
        if (this._pending === null)
            return -1;
        return Math.max(this._last + this._interval - nowMs, 0);
    }

    take(nowMs) {
        if (this._pending === null || this.remaining(nowMs) > 0)
            return null;
        const value = this._pending;
        this._pending = null;
        this._last = nowMs;
        return value;
    }

    /** Returns the held value regardless of time. */
    flush(nowMs) {
        const value = this._pending;
        this._pending = null;
        if (value !== null)
            this._last = nowMs;
        return value;
    }
}
