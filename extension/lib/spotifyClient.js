// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    MAX_LIKE_CACHE, MAX_QUEUE_ITEMS, QUEUE_COVER_PX, SPOTIFY_API_ORIGIN, SPOTIFY_IMAGE_ORIGIN,
    advanceQueueJump, extractSpotifyTrack, isSpotifyAd, isSpotifyPlayer, isTokenFresh,
    isValidClientId, parseQueueResponse, parseRetryAfterMs, parseSpotifyError,
    planQueueJump, queueCurrentId, queueJumpTrackKey, retargetQueueJump,
} from './spotifyLogic.js';

// Spotify's covers come at 64, 300 and 640 px. Up to 300 px they decode in the
// Shell in well under a millisecond, cheaper than starting a thumbnailer.
const QUEUE_INLINE_PIXELS = 320 * 320;

// Spotify's servers learn of a new track or a freshly started app a moment
// after the player does. Until then the queue comes back for the wrong track,
// or empty, so it is asked for again after these delays.
const QUEUE_RETRY_MS = Object.freeze([1000, 2000, 4000]);

// Brief gap between consecutive MPRIS Next calls during a multi-row queue jump,
// and the maximum wait for each track-change signal before aborting.
const QUEUE_JUMP_PACE_MS = 120;
const QUEUE_JUMP_TIMEOUT_MS = 2000;

/**
 * Runtime Spotify client for the Shell card. Performs zero network requests,
 * zero timers, zero Soup sessions, and zero Secret Service lookups when logged
 * out, closed, or switched to a non-Spotify player or non-track item.
 */
export class SpotifyClient {
    constructor({
        settings,
        secretStore = null,
        auth = null,
        http = null,
        apiOrigin = SPOTIFY_API_ORIGIN,
        imageOrigins = [SPOTIFY_IMAGE_ORIGIN],
        artwork = null,
        queueRetryMs = QUEUE_RETRY_MS,
        jumpPaceMs = QUEUE_JUMP_PACE_MS,
        jumpTimeoutMs = QUEUE_JUMP_TIMEOUT_MS,
        now = () => Date.now(),
    } = {}) {
        this._settings = settings;
        this._ownsTransport = !secretStore && !auth && !http;
        this._secretStore = secretStore;
        this._auth = auth;
        this._http = http;
        this._apiOrigin = String(apiOrigin).replace(/\/+$/, '');
        this._imageOrigins = imageOrigins;
        // Queue covers load only while the queue is open, through a loader that
        // is dropped when it closes. Decoded covers stay until the card closes.
        this._coverArtwork = artwork;
        this._ownsCoverArtwork = !artwork;
        this._covers = new Map();
        this._coverGen = 0;
        this._queueRetryMs = queueRetryMs;
        this._queueRetryId = 0;
        this._jumpPaceMs = jumpPaceMs;
        this._jumpTimeoutMs = jumpTimeoutMs;
        this._jump = null;
        this._jumpStepFn = null;
        this._jumpPaceId = 0;
        this._jumpTimeoutId = 0;
        this._jumpLatest = null;
        this._now = now;

        this._listeners = new Map();
        this._nextListenerId = 1;
        this._destroyed = false;

        this._clientId = this._readClientId();
        this._connected = this._readConnected();
        this._cardOpen = false;
        this._queueOpen = false;
        this._track = null;
        this._playing = false;
        this._liked = null;
        this._likeLoading = false;
        this._queue = [];
        this._queueLoading = false;
        this._queueWaiting = false;
        this._statusMessage = '';
        this._sessionExpired = false;
        this._burst = false;

        this._bundle = null;
        this._likeCache = new Map();
        this._retryAfterUntil = 0;

        this._sessionGen = 0;
        this._likeGen = 0;
        this._queueGen = 0;
        this._likeCancel = null;
        this._queueCancel = null;

        this._settingSigs = [
            this._settings.connect('changed::spotify-connected', () => this._onSessionChanged()),
            this._settings.connect('changed::spotify-auth-rev', () => this._onSessionChanged()),
            this._settings.connect('changed::spotify-client-id', () => this._onClientIdChanged()),
        ];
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

    get available() {
        return Boolean(
            !this._destroyed &&
            this._connected &&
            !this._sessionExpired &&
            isValidClientId(this._clientId) &&
            this._track
        );
    }

    get track() {
        return this._track;
    }

    get liked() {
        return this._liked;
    }

    get likeLoading() {
        return this._likeLoading;
    }

    get queue() {
        return this._queue;
    }

    get queueOpen() {
        return this._queueOpen;
    }

    /** The decoded cover for a queue item's `image` URL, once it has loaded. */
    queueCover(url) {
        return this._covers.get(url) ?? null;
    }

    get queueLoading() {
        return this._queueLoading;
    }

    /** True when Spotify reported nothing playing and an empty queue. */
    get queueWaiting() {
        return this._queueWaiting;
    }

    get queueJumping() {
        return this._jump !== null;
    }

    get queueJumpIndex() {
        return this._jump ? this._jump.targetIndex : -1;
    }

    get statusMessage() {
        return this._statusMessage;
    }

    get burst() {
        return this._burst;
    }

    _readClientId() {
        return (this._settings.get_string('spotify-client-id') ?? '').trim();
    }

    _readConnected() {
        return Boolean(this._settings.get_boolean('spotify-connected'));
    }

    _onClientIdChanged() {
        const nextId = this._readClientId();
        if (nextId === this._clientId)
            return;
        this._clientId = nextId;
        this._sessionGen++;
        this._bundle = null;
        this.cancelQueueJump(false);
        this._cancelRequests();
        this._wipeTransient();
        this._emit('changed');
    }

    _onSessionChanged() {
        const nextConnected = this._readConnected();
        this._connected = nextConnected;
        this._sessionGen++;
        this._sessionExpired = false;
        this.cancelQueueJump(false);
        this._cancelRequests();
        this._wipeSession();
        if (!nextConnected)
            this._releaseOwnedTransport();
        if (this._cardOpen && this.available) {
            this._fetchLike();
            if (this._queueOpen)
                this._fetchQueue();
        }
        this._emit('changed');
    }

    setCardOpen(open) {
        const nextOpen = Boolean(open);
        if (this._destroyed || nextOpen === this._cardOpen)
            return;
        this._cardOpen = nextOpen;
        this._burst = false;
        if (!nextOpen) {
            this._queueOpen = false;
            this.cancelQueueJump(false);
            this._cancelRequests();
            this._releaseCovers(true);
            this._emit('changed');
            return;
        }
        if (this.available) {
            this._fetchLike();
            if (this._queueOpen)
                this._fetchQueue();
        }
    }

    setQueueOpen(open) {
        const nextOpen = Boolean(open);
        if (this._destroyed || nextOpen === this._queueOpen)
            return;
        this._queueOpen = nextOpen;
        if (!nextOpen) {
            this.cancelQueueJump(true);
            this._cancelQueue();
            this._releaseCovers(false);
            this._emit('changed');
            return;
        }
        if (this._cardOpen && this.available)
            this._fetchQueue();
        else
            this._emit('changed');
    }

    jumpToQueueIndex(index, stepFn) {
        if (this._destroyed || !this.available || !this._cardOpen ||
            !this._queueOpen || typeof stepFn !== 'function')
            return false;
        if (this._jump) {
            const retarget = retargetQueueJump(this._jump, this._queue, index);
            if (retarget.action === 'noop')
                return true;
            if (retarget.action === 'cancel') {
                this.cancelQueueJump(true);
                return false;
            }
            this._jump = retarget.state;
            this._jumpStepFn = stepFn;
            this._emit('changed');
            return true;
        }
        const plan = planQueueJump(this._queue, index, this._track?.id ?? '');
        if (!plan)
            return false;
        this._cancelQueue();
        this._jump = plan;
        this._jumpStepFn = stepFn;
        this._jumpLatest = null;
        this._emit('changed');
        return this._issueQueueJumpStep();
    }

    _issueQueueJumpStep() {
        if (this._destroyed || !this._jump || !this._jumpStepFn)
            return false;
        // Arm the watchdog before calling stepFn so a synchronous track-change
        // callback can clear or replace it cleanly without being overwritten.
        this._clearJumpTimers();
        this._jumpTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._jumpTimeoutMs, () => {
            this._jumpTimeoutId = 0;
            this.cancelQueueJump(true);
            return GLib.SOURCE_REMOVE;
        });
        let ok = true;
        try {
            ok = this._jumpStepFn() !== false;
        } catch (_e) {
            ok = false;
        }
        if (!ok) {
            this.cancelQueueJump(true);
            return false;
        }
        return true;
    }

    _clearJumpTimers() {
        if (this._jumpPaceId) {
            GLib.Source.remove(this._jumpPaceId);
            this._jumpPaceId = 0;
        }
        if (this._jumpTimeoutId) {
            GLib.Source.remove(this._jumpTimeoutId);
            this._jumpTimeoutId = 0;
        }
    }

    cancelQueueJump(replayLatest = true) {
        if (!this._jump && !this._jumpPaceId && !this._jumpTimeoutId)
            return;
        this._clearJumpTimers();
        const latest = this._jumpLatest;
        this._jump = null;
        this._jumpStepFn = null;
        this._jumpLatest = null;
        if (replayLatest && latest && !this._destroyed) {
            const prevId = this._track?.id ?? null;
            this.setTrack(latest.player, latest.track);
            if ((this._track?.id ?? null) === prevId)
                this._emit('changed');
        } else if (!this._destroyed) {
            this._emit('changed');
        }
    }

    setTrack(player, track) {
        if (this._destroyed)
            return;
        let finishedJump = false;
        if (this._jump) {
            if (!isSpotifyPlayer(player) || isSpotifyAd(track) ||
                (player?.can && player.can.next === false)) {
                this.cancelQueueJump(false);
            } else {
                this._playing = player?.status === 'Playing';
                this._jumpLatest = {player, track};
                const res = advanceQueueJump(this._jump, queueJumpTrackKey(track));
                if (res.status === 'wait')
                    return;
                if (res.status === 'step') {
                    this._clearJumpTimers();
                    this._jump = res.state;
                    this._jumpPaceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._jumpPaceMs, () => {
                        this._jumpPaceId = 0;
                        this._issueQueueJumpStep();
                        return GLib.SOURCE_REMOVE;
                    });
                    return;
                }
                this._clearJumpTimers();
                this._jump = null;
                this._jumpStepFn = null;
                this._jumpLatest = null;
                finishedJump = true;
            }
        }
        const playing = player?.status === 'Playing';
        const resumed = playing && !this._playing;
        this._playing = playing;
        const next = isSpotifyPlayer(player) ? extractSpotifyTrack(track) : null;
        if ((next?.id ?? null) === (this._track?.id ?? null)) {
            if (finishedJump)
                this._emit('changed');
            // Spotify's servers drop a session that stays paused, and the queue
            // comes back empty until it plays again, so ask once it does.
            if (resumed && this._queueWaiting && this._cardOpen && this._queueOpen)
                this._fetchQueue();
            return;
        }
        this._track = next;
        this._burst = false;
        this._statusMessage = '';
        this._cancelRequests();
        this._queue = [];
        this._queueWaiting = false;
        this._liked = next && this._likeCache.has(next.id) ? this._likeCache.get(next.id) : null;
        this._emit('changed');
        if (this._cardOpen && this.available) {
            this._fetchLike();
            if (this._queueOpen)
                this._fetchQueue();
        }
    }

    async toggleLike() {
        if (!this.available || !this._track)
            return false;
        const target = this._track;
        const prevLiked = this._liked;
        const nextLiked = !(prevLiked === true);
        const gen = ++this._likeGen;
        this._likeCancel?.cancel();
        const cancel = new Gio.Cancellable();
        this._likeCancel = cancel;

        this._liked = nextLiked;
        this._burst = nextLiked;
        this._statusMessage = '';
        this._cacheLike(target.id, nextLiked);
        this._emit('changed');

        const encodedUri = encodeURIComponent(target.uri);
        const method = nextLiked ? 'PUT' : 'DELETE';
        const path = `/v1/me/library?uris=${encodedUri}`;

        try {
            const resp = await this._authorizedRequest({method, path, cancellable: cancel});
            if (this._isStaleLike(gen, target.id))
                return false;
            if (resp.status >= 200 && resp.status < 300) {
                this._likeLoading = false;
                return true;
            }
            const err = parseSpotifyError(resp.status, resp.bodyText);
            throw Object.assign(new Error(err.message), err);
        } catch (e) {
            if (e?.code === 'cancelled' || cancel.is_cancelled())
                return false;
            if (this._destroyed || !this._connected)
                return false;
            // Revert optimistic state even if user navigated away from track, keeping cache accurate.
            if (prevLiked === null || prevLiked === undefined)
                this._likeCache.delete(target.id);
            else
                this._cacheLike(target.id, prevLiked);
            if (this._isStaleLike(gen, target.id))
                return false;
            this._liked = prevLiked;
            this._burst = false;
            this._statusMessage = e.message ?? 'Could not update Spotify library.';
            this._emit('changed');
            return false;
        } finally {
            if (this._likeCancel === cancel)
                this._likeCancel = null;
        }
    }

    async _fetchLike() {
        if (!this._cardOpen || !this.available || !this._track)
            return;
        const target = this._track;
        if (this._likeCache.has(target.id)) {
            this._liked = this._likeCache.get(target.id);
            this._likeLoading = false;
            this._emit('changed');
            return;
        }
        const gen = ++this._likeGen;
        this._likeCancel?.cancel();
        const cancel = new Gio.Cancellable();
        this._likeCancel = cancel;
        this._likeLoading = true;
        this._statusMessage = '';
        this._emit('changed');

        try {
            const resp = await this._authorizedRequest({
                method: 'GET',
                path: `/v1/me/library/contains?uris=${encodeURIComponent(target.uri)}`,
                cancellable: cancel,
            });
            if (this._isStaleLike(gen, target.id) || !this._cardOpen)
                return;
            if (resp.status !== 200) {
                const err = parseSpotifyError(resp.status, resp.bodyText);
                this._statusMessage = err.message;
                this._likeLoading = false;
                this._emit('changed');
                return;
            }
            let arr;
            try {
                arr = JSON.parse(resp.bodyText);
            } catch (_e) {
                this._likeLoading = false;
                this._statusMessage = 'Unexpected Spotify response.';
                this._emit('changed');
                return;
            }
            if (!Array.isArray(arr) || typeof arr[0] !== 'boolean') {
                this._likeLoading = false;
                this._statusMessage = 'Unexpected Spotify response.';
                this._emit('changed');
                return;
            }
            const liked = arr[0];
            this._cacheLike(target.id, liked);
            this._liked = liked;
            this._burst = false;
            this._likeLoading = false;
            this._emit('changed');
        } catch (e) {
            if (e?.code === 'cancelled' || cancel.is_cancelled())
                return;
            if (this._isStaleLike(gen, target.id))
                return;
            this._likeLoading = false;
            this._statusMessage = e.message ?? 'Spotify check failed.';
            this._emit('changed');
        } finally {
            if (this._likeCancel === cancel)
                this._likeCancel = null;
        }
    }

    async _fetchQueue(attempt = 0) {
        if (!this._cardOpen || !this._queueOpen || !this.available || !this._track)
            return;
        const target = this._track;
        const gen = ++this._queueGen;
        this._clearQueueRetry();
        this._queueCancel?.cancel();
        const cancel = new Gio.Cancellable();
        this._queueCancel = cancel;
        this._queueLoading = true;
        this._emit('changed');

        try {
            const resp = await this._authorizedRequest({
                method: 'GET',
                path: '/v1/me/player/queue',
                cancellable: cancel,
            });
            if (this._isStaleQueue(gen, target.id) || this._jump || !this._cardOpen || !this._queueOpen)
                return;
            if (resp.status !== 200) {
                const err = parseSpotifyError(resp.status, resp.bodyText);
                this._queueLoading = false;
                this._statusMessage = err.message;
                this._emit('changed');
                return;
            }
            let data;
            try {
                data = JSON.parse(resp.bodyText);
            } catch (_e) {
                this._queueLoading = false;
                this._statusMessage = 'Unexpected Spotify queue response.';
                this._emit('changed');
                return;
            }
            const currentId = queueCurrentId(data);
            const retryMs = this._queueRetryMs[attempt];
            if (currentId !== target.id && retryMs !== undefined) {
                this._queueRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, retryMs, () => {
                    this._queueRetryId = 0;
                    if (gen === this._queueGen)
                        this._fetchQueue(attempt + 1);
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            // A track Spotify relinked for this market keeps a different id,
            // so after the last try any queue it gave is shown.
            this._queue = parseQueueResponse(data, MAX_QUEUE_ITEMS, this._imageOrigins);
            this._queueWaiting = currentId === '' && this._queue.length === 0;
            this._queueLoading = false;
            this._emit('changed');
            this._loadQueueCovers();
        } catch (e) {
            if (e?.code === 'cancelled' || cancel.is_cancelled())
                return;
            if (this._isStaleQueue(gen, target.id))
                return;
            this._queueLoading = false;
            this._statusMessage = e.message ?? 'Spotify queue unavailable.';
            this._emit('changed');
        } finally {
            if (this._queueCancel === cancel)
                this._queueCancel = null;
        }
    }

    async _ensureTransport() {
        if (this._secretStore && this._http && this._auth)
            return;
        const [{SpotifyAuth, createHttpClient}, {SpotifySecretStore}] = await Promise.all([
            import('./spotifyAuth.js'),
            import('./spotifySecret.js'),
        ]);
        if (this._destroyed || !this._connected)
            return;
        if (!this._secretStore)
            this._secretStore = new SpotifySecretStore();
        if (!this._http)
            this._http = createHttpClient();
        if (!this._auth)
            this._auth = new SpotifyAuth({secretStore: this._secretStore, http: this._http, now: this._now});
    }

    _releaseOwnedTransport() {
        if (!this._ownsTransport)
            return;
        this._auth?.destroy();
        this._http?.destroy();
        this._auth = null;
        this._http = null;
        this._secretStore = null;
    }

    _expireSession() {
        this._sessionGen++;
        this._sessionExpired = true;
        this._wipeSession();
        try {
            if (this._settings?.get_boolean?.('spotify-connected'))
                this._settings.set_boolean('spotify-connected', false);
        } catch (_e) {
            // Read-only mock settings may not implement set_boolean.
        }
        this._emit('changed');
    }

    _isSessionCurrent(sessionGen, cancellable) {
        return !this._destroyed && this._connected && this._sessionGen === sessionGen &&
            !cancellable?.is_cancelled();
    }

    async _authorizedRequest({method, path, cancellable}) {
        const sessionGen = this._sessionGen;
        if (!this._isSessionCurrent(sessionGen, cancellable))
            throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
        if (this._now() < this._retryAfterUntil)
            throw Object.assign(new Error('Spotify rate limit active. Try again shortly.'), {code: 'rate-limited'});

        await this._ensureTransport();
        if (!this._isSessionCurrent(sessionGen, cancellable))
            throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
        let bundle = await this._ensureFreshBundle(cancellable, sessionGen);
        if (!this._isSessionCurrent(sessionGen, cancellable) || !this._http)
            throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
        const url = `${this._apiOrigin}${path}`;
        let resp = await this._http.request({
            method,
            url,
            headers: {Authorization: `Bearer ${bundle.accessToken}`},
            cancellable,
        });
        if (!this._isSessionCurrent(sessionGen, cancellable))
            throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});

        if (resp.status === 429) {
            this._recordRetryAfter(resp.headers?.retryAfter);
            return resp;
        }
        if (resp.status === 401 && this._isSessionCurrent(sessionGen, cancellable)) {
            try {
                bundle = await this._auth.refresh(this._clientId, bundle, cancellable);
                if (!this._isSessionCurrent(sessionGen, cancellable) || !this._http)
                    throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
                this._bundle = bundle;
            } catch (e) {
                if (e?.code === 'auth-expired' && this._sessionGen === sessionGen && !this._destroyed)
                    this._expireSession();
                throw e;
            }
            resp = await this._http.request({
                method,
                url,
                headers: {Authorization: `Bearer ${bundle.accessToken}`},
                cancellable,
            });
            if (!this._isSessionCurrent(sessionGen, cancellable))
                throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
            if (resp.status === 429)
                this._recordRetryAfter(resp.headers?.retryAfter);
        }
        return resp;
    }

    async _ensureFreshBundle(cancellable, sessionGen = this._sessionGen) {
        await this._ensureTransport();
        if (!this._isSessionCurrent(sessionGen, cancellable))
            throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
        if (!this._bundle) {
            const loaded = await this._secretStore.load(cancellable);
            if (!this._isSessionCurrent(sessionGen, cancellable))
                throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
            if (!loaded.ok)
                throw Object.assign(new Error(loaded.message), {code: loaded.code});
            if (!loaded.bundle) {
                this._expireSession();
                throw Object.assign(new Error('Spotify session not found. Sign in in settings.'), {
                    code: 'auth-expired',
                });
            }
            this._bundle = loaded.bundle;
        }
        if (!isTokenFresh(this._bundle, this._now())) {
            try {
                const updated = await this._auth.refresh(this._clientId, this._bundle, cancellable);
                if (!this._isSessionCurrent(sessionGen, cancellable))
                    throw Object.assign(new Error('Spotify is signed out.'), {code: 'cancelled'});
                this._bundle = updated;
            } catch (e) {
                if (e?.code === 'auth-expired' && this._sessionGen === sessionGen && !this._destroyed)
                    this._expireSession();
                throw e;
            }
        }
        return this._bundle;
    }

    _recordRetryAfter(headerValue) {
        const waitMs = parseRetryAfterMs(headerValue, this._now());
        if (waitMs > 0)
            this._retryAfterUntil = Math.max(this._retryAfterUntil, this._now() + waitMs);
    }

    _cacheLike(trackId, liked) {
        if (this._likeCache.has(trackId))
            this._likeCache.delete(trackId);
        else if (this._likeCache.size >= MAX_LIKE_CACHE)
            this._likeCache.delete(this._likeCache.keys().next().value);
        this._likeCache.set(trackId, liked);
    }

    _isStaleLike(gen, trackId) {
        return this._destroyed || !this._connected || gen !== this._likeGen ||
            this._track?.id !== trackId;
    }

    _isStaleQueue(gen, trackId) {
        return this._destroyed || !this._connected || gen !== this._queueGen ||
            this._track?.id !== trackId;
    }

    _cancelLike() {
        this._likeGen++;
        this._likeCancel?.cancel();
        this._likeCancel = null;
        this._likeLoading = false;
    }

    // One cover at a time, each about 12 KB once decoded. A newer queue, a
    // closed queue or a closed card stops the loop.
    async _loadQueueCovers() {
        const gen = ++this._coverGen;
        const wanted = new Set(this._queue.map(item => item.image).filter(Boolean));
        for (const url of [...this._covers.keys()]) {
            if (!wanted.has(url))
                this._covers.delete(url);
        }
        const missing = [...wanted].filter(url => !this._covers.has(url));
        if (missing.length === 0)
            return;
        const current = () => gen === this._coverGen && this._queueOpen && !this._destroyed;
        if (!this._coverArtwork) {
            let Artwork;
            try {
                ({Artwork} = await import('./artwork.js'));
            } catch (_e) {
                return;
            }
            if (!current())
                return;
            this._coverArtwork ??= new Artwork({
                inlinePixels: QUEUE_INLINE_PIXELS,
                palette: false,
                cacheLimit: 0,
            });
        }
        for (const url of missing) {
            const result = await this._coverArtwork.load(url, QUEUE_COVER_PX);
            if (!current())
                return;
            if (result?.pixbuf) {
                this._covers.set(url, result.pixbuf);
                this._emit('queue-cover', url);
            }
        }
    }

    _releaseCovers(clear) {
        this._coverGen++;
        if (this._ownsCoverArtwork) {
            this._coverArtwork?.destroy();
            this._coverArtwork = null;
        }
        if (clear)
            this._covers.clear();
    }

    _clearQueueRetry() {
        if (this._queueRetryId) {
            GLib.Source.remove(this._queueRetryId);
            this._queueRetryId = 0;
        }
    }

    _cancelQueue() {
        this._queueGen++;
        this._clearQueueRetry();
        this._coverGen++;
        this._queueCancel?.cancel();
        this._queueCancel = null;
        this._queueLoading = false;
    }

    _cancelRequests() {
        this._cancelLike();
        this._cancelQueue();
    }

    _wipeTransient() {
        this._cancelRequests();
        this._liked = null;
        this._queue = [];
        this._queueWaiting = false;
        this._statusMessage = '';
        this._burst = false;
        this._releaseCovers(true);
    }

    _wipeSession() {
        this.cancelQueueJump(false);
        this._wipeTransient();
        this._bundle = null;
        this._likeCache.clear();
        this._retryAfterUntil = 0;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._sessionGen++;
        this.cancelQueueJump(false);
        this._cancelRequests();
        this._wipeSession();
        this._releaseOwnedTransport();
        for (const id of this._settingSigs)
            this._settings?.disconnect(id);
        this._settingSigs = [];
        this._listeners.clear();
        this._settings = null;
        this._secretStore = null;
        this._auth = null;
        this._http = null;
    }
}
