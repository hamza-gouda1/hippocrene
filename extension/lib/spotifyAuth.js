// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {
    DEFAULT_ALLOWED_ORIGINS, MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS,
    SPOTIFY_ACCOUNTS_ORIGIN, isAllowedUrl, isValidClientId, parseSpotifyError,
} from './spotifyLogic.js';

const CHUNK_BYTES = 16384;
const _decoder = new TextDecoder();
const _encoder = new TextEncoder();

export function makeError(code, message, extra = {}) {
    const err = new Error(message);
    err.code = code;
    Object.assign(err, extra);
    return err;
}

export function sha256Bytes(text) {
    const hex = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, String(text), -1);
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++)
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

function sendAsync(session, msg, cancellable) {
    return new Promise((resolve, reject) => {
        session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                resolve(s.send_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

export function readBytesAsync(stream, size, cancellable) {
    return new Promise((resolve, reject) => {
        stream.read_bytes_async(size, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                resolve(s.read_bytes_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/** Strict libsoup 3 client: origin allowlist, no redirects, bounded response & timeout. */
export function createHttpClient({
    allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
} = {}) {
    let session = new Soup.Session({max_conns: 4, max_conns_per_host: 2});
    session.set_user_agent('Hippocrene');

    return {
        async request({
            method = 'GET',
            url,
            headers = {},
            body = null,
            contentType = 'application/x-www-form-urlencoded',
            cancellable = null,
        } = {}) {
            if (!session)
                throw makeError('cancelled', 'HTTP client destroyed.');
            if (!isAllowedUrl(url, allowedOrigins))
                throw makeError('disallowed-origin', `Blocked request to disallowed origin: ${url}`);
            if (cancellable?.is_cancelled())
                throw makeError('cancelled', 'Request cancelled.');

            const msg = Soup.Message.new(method, url);
            if (!msg)
                throw makeError('bad-url', 'Invalid Spotify request URL.');
            msg.add_flags(Soup.MessageFlags.NO_REDIRECT);
            for (const [k, v] of Object.entries(headers)) {
                if (v !== undefined && v !== null && v !== '')
                    msg.request_headers.append(k, String(v));
            }
            if (body !== null && body !== undefined)
                msg.set_request_body_from_bytes(contentType, new GLib.Bytes(_encoder.encode(String(body))));

            const innerCancel = new Gio.Cancellable();
            let timedOut = false;
            let oversized = false;
            const parentSig = cancellable
                ? cancellable.connect(() => innerCancel.cancel())
                : 0;
            let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timeoutId = 0;
                timedOut = true;
                innerCancel.cancel();
                return GLib.SOURCE_REMOVE;
            });

            let stream = null;
            try {
                stream = await sendAsync(session, msg, innerCancel);
                // Read guint status-code property directly because GJS rejects HTTP
                // status codes missing from Soup.Status (such as 429).
                const status = msg.status_code;
                if (status >= 300 && status < 400)
                    throw makeError('redirect-blocked', `Blocked HTTP redirect (${status}).`, {status});

                const chunks = [];
                let total = 0;
                while (true) {
                    const bytes = await readBytesAsync(stream, CHUNK_BYTES, innerCancel);
                    const chunk = bytes.get_data();
                    if (!chunk || chunk.length === 0)
                        break;
                    total += chunk.length;
                    if (total > maxBytes) {
                        oversized = true;
                        innerCancel.cancel();
                        throw makeError('response-too-large', 'Spotify response exceeded size limit.', {status});
                    }
                    chunks.push(chunk);
                }

                const merged = new Uint8Array(total);
                let offset = 0;
                for (const c of chunks) {
                    merged.set(c, offset);
                    offset += c.length;
                }
                const respHeaders = msg.get_response_headers();
                const retryAfter = respHeaders?.get_one('Retry-After') ?? '';
                return {
                    status,
                    headers: {retryAfter},
                    bodyText: _decoder.decode(merged),
                };
            } catch (e) {
                if (oversized)
                    throw makeError('response-too-large', 'Spotify response exceeded size limit.');
                if (timedOut)
                    throw makeError('timeout', 'Spotify request timed out.');
                if (cancellable?.is_cancelled())
                    throw makeError('cancelled', 'Request cancelled.');
                if (e.code)
                    throw e;
                throw makeError('network-error', e.message ?? 'Network request failed.');
            } finally {
                if (timeoutId) {
                    GLib.Source.remove(timeoutId);
                    timeoutId = 0;
                }
                if (parentSig && cancellable)
                    cancellable.disconnect(parentSig);
                if (stream) {
                    try {
                        stream.close_async(GLib.PRIORITY_DEFAULT, null, (s, r) => {
                            try {
                                s.close_finish(r);
                            } catch (_e) {
                                // Already closed.
                            }
                        });
                    } catch (_e) {
                        // Already closed.
                    }
                }
            }
        },

        destroy() {
            session?.abort();
            session = null;
        },
    };
}

export function encodeForm(fields) {
    return Object.entries(fields)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
}

// Token refresh and sign-out, which the Shell needs. Signing in opens a browser
// and listens on a port, so it lives in spotifyLogin.js, which only Preferences
// loads.
export class SpotifyAuth {
    constructor({
        secretStore,
        http = null,
        accountsOrigin = SPOTIFY_ACCOUNTS_ORIGIN,
        allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
        now = () => Date.now(),
    } = {}) {
        this._secretStore = secretStore;
        this._ownsHttp = !http;
        this._http = http ?? createHttpClient({allowedOrigins});
        this._accountsOrigin = String(accountsOrigin).replace(/\/+$/, '');
        this._allowedOrigins = allowedOrigins;
        this._now = now;

        this._refreshPromise = null;
        this._refreshCancel = null;
        this._destroyed = false;
    }

    /** Single-flight token refresh supporting refresh-token rotation cleanly. */
    async refresh(clientId, bundle, cancellable = null) {
        if (this._destroyed)
            throw makeError('cancelled', 'Spotify authentication is shut down.');
        if (cancellable?.is_cancelled())
            throw makeError('cancelled', 'Refresh cancelled.');
        if (!isValidClientId(clientId) || !bundle?.refreshToken) {
            await this._secretStore.clear();
            throw makeError('auth-expired', 'Spotify session expired. Sign in again in settings.');
        }

        if (!this._refreshPromise) {
            const refreshCancel = new Gio.Cancellable();
            this._refreshCancel = refreshCancel;
            this._refreshPromise = (async () => {
                try {
                    const resp = await this._http.request({
                        method: 'POST',
                        url: `${this._accountsOrigin}/api/token`,
                        body: encodeForm({
                            grant_type: 'refresh_token',
                            refresh_token: bundle.refreshToken,
                            client_id: clientId.trim(),
                        }),
                        contentType: 'application/x-www-form-urlencoded',
                        cancellable: refreshCancel,
                    });
                    if (resp.status === 400 || resp.status === 401) {
                        const errInfo = parseSpotifyError(resp.status, resp.bodyText);
                        await this._secretStore.clear();
                        throw makeError('auth-expired', errInfo.message, {status: resp.status});
                    }
                    if (resp.status !== 200) {
                        const errInfo = parseSpotifyError(resp.status, resp.bodyText);
                        throw makeError(errInfo.code, errInfo.message, {
                            status: resp.status,
                            retryAfter: resp.headers?.retryAfter ?? '',
                        });
                    }
                    let data;
                    try {
                        data = JSON.parse(resp.bodyText);
                    } catch (_e) {
                        throw makeError('bad-json', 'Invalid token refresh response from Spotify.');
                    }
                    if (!data || typeof data.access_token !== 'string' || !data.access_token)
                        throw makeError('bad-json', 'Missing access token in refresh response.');
                    const expiresInSec = Number.isFinite(Number(data.expires_in))
                        ? Number(data.expires_in) : 3600;
                    const updated = {
                        accessToken: data.access_token,
                        refreshToken: typeof data.refresh_token === 'string' && data.refresh_token
                            ? data.refresh_token
                            : bundle.refreshToken,
                        expiresAtMs: this._now() + Math.max(60, expiresInSec) * 1000,
                        scope: typeof data.scope === 'string' && data.scope ? data.scope : (bundle.scope ?? ''),
                        tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
                    };
                    if (refreshCancel.is_cancelled() || this._destroyed)
                        throw makeError('cancelled', 'Refresh cancelled.');
                    const saveRes = await this._secretStore.save(updated, refreshCancel);
                    if (refreshCancel.is_cancelled() || this._destroyed)
                        throw makeError('cancelled', 'Refresh cancelled.');
                    if (!saveRes.ok)
                        throw makeError(saveRes.code, saveRes.message);
                    return updated;
                } finally {
                    this._refreshPromise = null;
                    this._refreshCancel = null;
                }
            })();
        }

        const result = await this._refreshPromise;
        if (cancellable?.is_cancelled())
            throw makeError('cancelled', 'Refresh cancelled.');
        return result;
    }

    async logout() {
        this._refreshCancel?.cancel();
        const pendingRefresh = this._refreshPromise;
        if (pendingRefresh)
            await pendingRefresh.catch(() => {});
        return this._secretStore.clear();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._refreshCancel?.cancel();
        this._refreshPromise = null;
        if (this._ownsHttp)
            this._http?.destroy?.();
        this._http = null;
    }
}
