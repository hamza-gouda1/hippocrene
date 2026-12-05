// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';

import {createHttpClient} from './http.js';
import {
    LRCLIB_ORIGIN, MAX_LYRICS_BYTES, buildQuery, cleanTitle, parseLrclibItem,
    pickResult, searchQuery, trackKey, trackQuery,
} from './lyricsLogic.js';

const REQUEST_TIMEOUT_MS = 10000;
const USER_AGENT = 'Hippocrene (https://github.com/hamza-gouda1/hippocrene)';
// A search can answer with many records. Looking at the first few is enough.
const MAX_SEARCH_ITEMS = 20;

const MESSAGES = Object.freeze({
    'unavailable': 'Lyrics service unavailable.',
    'busy': 'Lyrics service is busy. Try again later.',
    'timeout': 'Lyrics request timed out.',
    'too-large': 'Lyrics response was too large.',
    'bad-json': 'Lyrics response could not be read.',
});

function _failure(code) {
    return Object.assign(new Error(MESSAGES[code]), {lyricsCode: code});
}

/**
 * Looks up lyrics on LRCLIB for the Shell card. Performs no request, creates no
 * Soup session and holds no source until the card is shown with its Lyrics
 * drawer open on a track that is not cached yet.
 */
export class LyricsClient {
    constructor({http = null, origin = LRCLIB_ORIGIN, cacheSize = 8} = {}) {
        this._ownsHttp = !http;
        this._http = http;
        this._origin = String(origin).replace(/\/+$/, '');
        this._cacheSize = Math.max(1, cacheSize);
        this._cache = new Map();

        this._listeners = new Map();
        this._nextListenerId = 1;
        this._destroyed = false;

        this._track = null;
        this._key = '';
        this._open = false;
        this._state = 'idle';
        this._lines = [];
        this._message = '';
        this._errorCode = '';

        this._gen = 0;
        this._cancel = null;
    }

    connect(signal, callback) {
        if (!this._listeners.has(signal))
            this._listeners.set(signal, new Map());
        const id = this._nextListenerId++;
        this._listeners.get(signal).set(id, callback);
        return id;
    }

    disconnect(id) {
        for (const map of this._listeners.values())
            map.delete(id);
    }

    _emit(signal, ...args) {
        if (this._destroyed)
            return;
        const map = this._listeners.get(signal);
        if (!map)
            return;
        for (const fn of [...map.values()])
            fn(this, ...args);
    }

    /** 'idle' | 'loading' | 'synced' | 'plain' | 'instrumental' | 'none' | 'error' */
    get state() {
        return this._state;
    }

    /** `[{ms, text}]` for synced and plain lyrics, otherwise empty. Plain lines have ms -1. */
    get lines() {
        return this._lines;
    }

    /** An English message for state 'error', otherwise ''. */
    get message() {
        return this._message;
    }

    /** 'unavailable' | 'busy' | 'timeout' | 'too-large' | 'bad-json' for state 'error', otherwise ''. */
    get errorCode() {
        return this._errorCode;
    }

    /** The key of the track that the state belongs to, or '' without one. */
    get trackKey() {
        return this._key;
    }

    /** Sets the track, or null for none. Cheap when its key has not changed. */
    setTrack(track) {
        if (this._destroyed)
            return;
        const key = track ? trackKey(track) : '';
        if (key === this._key) {
            // A length that arrives late still helps pick the right match.
            if (key)
                this._track = {...track};
            return;
        }
        this._cancelRequest();
        this._track = key ? {...track} : null;
        this._key = key;
        const cached = key ? this._cacheGet(key) : null;
        if (cached)
            this._apply(cached);
        else
            this._reset('idle');
        this._emit('changed');
        if (this._open && !cached && key)
            this._fetch();
    }

    /** True only while the card is shown and its Lyrics drawer is open. */
    setOpen(open) {
        open = Boolean(open);
        if (this._destroyed || open === this._open)
            return;
        this._open = open;
        if (!open) {
            this._cancelRequest();
            if (this._state === 'loading') {
                this._reset('idle');
                this._emit('changed');
            }
            return;
        }
        // An error is not cached, so opening the drawer again asks again.
        if (this._key && (this._state === 'idle' || this._state === 'error'))
            this._fetch();
    }

    /** Asks again after an error. */
    retry() {
        if (this._destroyed || this._state !== 'error')
            return;
        if (this._open && this._key) {
            this._fetch();
            return;
        }
        this._reset('idle');
        this._emit('changed');
    }

    destroy() {
        if (this._destroyed)
            return;
        this._cancelRequest();
        this._destroyed = true;
        if (this._ownsHttp)
            this._http?.destroy();
        this._http = null;
        this._cache.clear();
        this._listeners.clear();
        this._track = null;
        this._lines = [];
    }

    _reset(state) {
        this._state = state;
        this._lines = [];
        this._message = '';
        this._errorCode = '';
    }

    _apply({kind, lines}) {
        this._state = kind;
        this._lines = lines;
        this._message = '';
        this._errorCode = '';
    }

    // Least recently used goes first in a Map's order, so a hit moves to the end.
    _cacheGet(key) {
        const hit = this._cache.get(key);
        if (!hit)
            return null;
        this._cache.delete(key);
        this._cache.set(key, hit);
        return hit;
    }

    _cachePut(key, value) {
        this._cache.delete(key);
        this._cache.set(key, value);
        while (this._cache.size > this._cacheSize)
            this._cache.delete(this._cache.keys().next().value);
    }

    _cancelRequest() {
        this._gen++;
        this._cancel?.cancel();
        this._cancel = null;
    }

    _ensureHttp() {
        if (!this._http) {
            this._http = createHttpClient({
                allowedOrigins: [this._origin],
                maxBytes: MAX_LYRICS_BYTES,
                timeoutMs: REQUEST_TIMEOUT_MS,
                userAgent: USER_AGENT,
            });
        }
        return this._http;
    }

    async _fetch() {
        this._cancelRequest();
        const gen = this._gen;
        const key = this._key;
        const track = this._track;
        const cancel = new Gio.Cancellable();
        this._cancel = cancel;
        this._reset('loading');
        this._emit('changed');

        try {
            const result = await this._lookup(track, cancel);
            if (this._isStale(gen, cancel))
                return;
            this._cachePut(key, result);
            this._apply(result);
        } catch (e) {
            if (e?.code === 'cancelled' || this._isStale(gen, cancel))
                return;
            const code = e?.lyricsCode ?? _codeFor(e);
            this._reset('error');
            this._message = MESSAGES[code];
            this._errorCode = code;
        } finally {
            if (this._cancel === cancel)
                this._cancel = null;
        }
        this._emit('changed');
    }

    _isStale(gen, cancel) {
        return this._destroyed || gen !== this._gen || cancel.is_cancelled();
    }

    async _lookup(track, cancellable) {
        // An exact match needs the album and the length, which browsers often
        // leave out. Without them, go straight to the search.
        const query = trackQuery(track);
        if (query.album_name && query.duration) {
            const exact = await this._getJson('/api/get', query, cancellable);
            if (exact.status === 200)
                return parseLrclibItem(exact.data);
            if (exact.status !== 404 && exact.status !== 400)
                throw _statusFailure(exact.status);
        }

        // Not an exact match. Search by title and artist, then once more with
        // the title stripped of decorations such as "- Remastered 2011".
        const titles = [track.title];
        const plain = cleanTitle(track.title);
        if (plain !== String(track.title).trim())
            titles.push(plain);
        for (const title of titles) {
            const query = searchQuery({title, artist: track.artist});
            const found = await this._getJson('/api/search', query, cancellable);
            if (found.status === 404)
                continue;
            if (found.status !== 200)
                throw _statusFailure(found.status);
            const items = Array.isArray(found.data) ? found.data.slice(0, MAX_SEARCH_ITEMS) : [];
            const result = parseLrclibItem(pickResult(items, track.lengthUs));
            if (result.kind !== 'none')
                return result;
        }
        return {kind: 'none', lines: []};
    }

    async _getJson(path, fields, cancellable) {
        const resp = await this._ensureHttp().request({
            method: 'GET',
            url: `${this._origin}${path}?${buildQuery(fields)}`,
            headers: {Accept: 'application/json'},
            cancellable,
        });
        if (resp.status !== 200)
            return {status: resp.status, data: null};
        try {
            return {status: 200, data: JSON.parse(resp.bodyText)};
        } catch (_e) {
            throw _failure('bad-json');
        }
    }
}

function _statusFailure(status) {
    return _failure(status === 429 ? 'busy' : 'unavailable');
}

function _codeFor(e) {
    if (e?.code === 'timeout')
        return 'timeout';
    if (e?.code === 'response-too-large')
        return 'too-large';
    return 'unavailable';
}
