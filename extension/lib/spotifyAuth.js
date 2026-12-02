// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {
    CALLBACK_HTML_DENIED, CALLBACK_HTML_ERROR, CALLBACK_HTML_OK,
    CALLBACK_PATH, CALLBACK_TIMEOUT_MS, DEFAULT_ALLOWED_ORIGINS,
    MAX_CALLBACK_REQUEST_BYTES, MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS,
    SPOTIFY_ACCOUNTS_ORIGIN, buildAuthorizeUrl, formatHttpResponse,
    generateState, generateVerifier, isAllowedUrl, isValidClientId,
    parseCallbackRequest, parseSpotifyError, pkceChallenge,
} from './spotifyLogic.js';

const CHUNK_BYTES = 16384;
const _decoder = new TextDecoder();
const _encoder = new TextEncoder();

function makeError(code, message, extra = {}) {
    const err = new Error(message);
    err.code = code;
    Object.assign(err, extra);
    return err;
}

export function readRandomBytes(length = 32) {
    const file = Gio.File.new_for_path('/dev/urandom');
    const stream = file.read(null);
    try {
        const out = new Uint8Array(length);
        let offset = 0;
        while (offset < length) {
            const bytes = stream.read_bytes(length - offset, null);
            const data = bytes.get_data();
            if (!data || data.length === 0)
                throw new Error('Short read from /dev/urandom');
            out.set(data, offset);
            offset += data.length;
        }
        return out;
    } finally {
        try {
            stream.close(null);
        } catch (_e) {
            // Stream already closed.
        }
    }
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

function readBytesAsync(stream, size, cancellable) {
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

function acceptAsync(listener, cancellable) {
    return new Promise((resolve, reject) => {
        listener.accept_async(cancellable, (l, res) => {
            try {
                resolve(l.accept_finish(res)[0]);
            } catch (e) {
                reject(e);
            }
        });
    });
}

function writeAllAsync(outputStream, str, cancellable = null) {
    const bytes = new GLib.Bytes(_encoder.encode(str));
    return new Promise((resolve, reject) => {
        outputStream.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                resolve(s.write_bytes_finish(res));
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

function bindLoopbackListener(preferredPort) {
    const loopback = Gio.InetAddress.new_loopback(Gio.SocketFamily.IPV4);
    const tryBind = port => {
        const listener = new Gio.SocketListener();
        const wantAddr = new Gio.InetSocketAddress({address: loopback, port});
        const [, effectiveAddr] = listener.add_address(
            wantAddr, Gio.SocketType.STREAM, Gio.SocketProtocol.TCP, null);
        return [listener, effectiveAddr.get_port()];
    };
    if (preferredPort > 0) {
        try {
            return tryBind(preferredPort);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.ADDRESS_IN_USE))
                throw e;
        }
    }
    return tryBind(0);
}

async function readHttpHeaderBlock(inputStream, maxBytes, timeoutMs, outerCancel) {
    if (outerCancel?.is_cancelled())
        return {status: 'error', text: ''};
    const connCancel = new Gio.Cancellable();
    let timedOut = false;
    const outerSig = outerCancel ? outerCancel.connect(() => connCancel.cancel()) : 0;
    let timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
        timerId = 0;
        timedOut = true;
        connCancel.cancel();
        return GLib.SOURCE_REMOVE;
    });
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const bytes = await readBytesAsync(inputStream, 2048, connCancel);
            const data = bytes.get_data();
            if (!data || data.length === 0)
                break;
            total += data.length;
            if (total > maxBytes)
                return {status: 'too-large', text: ''};
            chunks.push(data);
            const merged = new Uint8Array(total);
            let pos = 0;
            for (const c of chunks) {
                merged.set(c, pos);
                pos += c.length;
            }
            const text = _decoder.decode(merged);
            if (text.includes('\r\n\r\n') || text.includes('\n\n'))
                return {status: 'ok', text};
        }
        const merged = new Uint8Array(total);
        let pos = 0;
        for (const c of chunks) {
            merged.set(c, pos);
            pos += c.length;
        }
        return {status: 'ok', text: _decoder.decode(merged)};
    } catch (_e) {
        if (timedOut)
            return {status: 'timeout', text: ''};
        return {status: 'error', text: ''};
    } finally {
        if (timerId) {
            GLib.Source.remove(timerId);
            timerId = 0;
        }
        if (outerSig && outerCancel)
            outerCancel.disconnect(outerSig);
    }
}

/**
 * Starts a single-shot IPv4 loopback (`127.0.0.1`) HTTP listener for OAuth PKCE.
 * Closes immediately after receiving a `/callback` request so codes/states cannot replay.
 */
export function startLoopbackCallback({
    expectedState,
    preferredPort = 0,
    timeoutMs = CALLBACK_TIMEOUT_MS,
    readTimeoutMs = 5000,
    cancellable = null,
} = {}) {
    const [listener, port] = bindLoopbackListener(preferredPort);
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    const acceptCancel = new Gio.Cancellable();
    let closed = false;
    let overallTimer = 0;
    let parentSig = 0;
    let rejectOuter = null;

    const cleanup = (inCancelCallback = false) => {
        if (closed)
            return;
        closed = true;
        if (overallTimer) {
            GLib.Source.remove(overallTimer);
            overallTimer = 0;
        }
        if (parentSig && cancellable) {
            const sig = parentSig;
            parentSig = 0;
            if (inCancelCallback) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    cancellable.disconnect(sig);
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                cancellable.disconnect(sig);
            }
        }
        acceptCancel.cancel();
        try {
            listener.close();
        } catch (_e) {
            // Already closed.
        }
    };

    const promise = new Promise((resolve, reject) => {
        rejectOuter = reject;
        if (cancellable?.is_cancelled()) {
            cleanup();
            reject(makeError('cancelled', 'Spotify sign-in cancelled.'));
            return;
        }
        if (cancellable) {
            parentSig = cancellable.connect(() => {
                cleanup(true);
                reject(makeError('cancelled', 'Spotify sign-in cancelled.'));
            });
        }
        overallTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            overallTimer = 0;
            cleanup();
            reject(makeError('callback-timeout', 'Spotify sign-in timed out.'));
            return GLib.SOURCE_REMOVE;
        });

        const safeCloseConn = conn => {
            try {
                conn.close(null);
            } catch (_e) {
                // Socket already closed.
            }
        };

        const handleConn = async conn => {
            const inStream = conn.get_input_stream();
            const outStream = conn.get_output_stream();
            try {
                const req = await readHttpHeaderBlock(
                    inStream, MAX_CALLBACK_REQUEST_BYTES, readTimeoutMs, acceptCancel);
                if (closed)
                    return;
                if (req.status === 'too-large') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('413 Content Too Large', CALLBACK_HTML_ERROR)).catch(() => {});
                    return;
                }
                if (req.status === 'timeout') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('408 Request Timeout', CALLBACK_HTML_ERROR)).catch(() => {});
                    return;
                }
                if (req.status !== 'ok')
                    return;

                const parsed = parseCallbackRequest(req.text, CALLBACK_PATH, expectedState, port);
                if (parsed.kind === 'bad-host') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('400 Bad Request', CALLBACK_HTML_ERROR)).catch(() => {});
                    return;
                }
                if (parsed.kind === 'method-not-allowed') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('405 Method Not Allowed', CALLBACK_HTML_ERROR)).catch(() => {});
                    return;
                }
                if (parsed.kind === 'ignore' || parsed.kind === 'wrong-path') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('404 Not Found', CALLBACK_HTML_ERROR)).catch(() => {});
                    return;
                }
                if (closed)
                    return;

                // First valid /callback request consumes the single-shot listener immediately.
                cleanup();
                if (parsed.kind === 'ok') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('200 OK', CALLBACK_HTML_OK)).catch(() => {});
                    resolve({code: parsed.code});
                    return;
                }
                if (parsed.kind === 'denied') {
                    await writeAllAsync(outStream,
                        formatHttpResponse('200 OK', CALLBACK_HTML_DENIED)).catch(() => {});
                    reject(makeError('access-denied', 'Spotify sign-in was cancelled.'));
                    return;
                }
                await writeAllAsync(outStream,
                    formatHttpResponse('400 Bad Request', CALLBACK_HTML_ERROR)).catch(() => {});
                reject(makeError(
                    parsed.kind === 'bad-state' ? 'bad-state' : (parsed.reason ?? 'callback-error'),
                    'Invalid Spotify sign-in callback.'));
            } finally {
                safeCloseConn(conn);
            }
        };

        (async () => {
            const activeConns = new Set();
            while (!closed) {
                let conn;
                try {
                    conn = await acceptAsync(listener, acceptCancel);
                } catch (_e) {
                    break;
                }
                if (activeConns.size >= 8) {
                    safeCloseConn(conn);
                    continue;
                }
                const task = handleConn(conn).finally(() => activeConns.delete(task));
                activeConns.add(task);
            }
        })();
    });

    return {
        port,
        redirectUri,
        promise,
        cancel() {
            const wasClosed = closed;
            cleanup();
            if (!wasClosed)
                rejectOuter?.(makeError('cancelled', 'Spotify sign-in cancelled.'));
        },
    };
}

function encodeForm(fields) {
    return Object.entries(fields)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
}

export class SpotifyAuth {
    constructor({
        secretStore,
        http = null,
        accountsOrigin = SPOTIFY_ACCOUNTS_ORIGIN,
        allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
        openBrowser = null,
        preferredPort = 0,
        callbackTimeoutMs = CALLBACK_TIMEOUT_MS,
        readTimeoutMs = 5000,
        now = () => Date.now(),
        randomBytes = readRandomBytes,
        sha256 = sha256Bytes,
    } = {}) {
        this._secretStore = secretStore;
        this._ownsHttp = !http;
        this._http = http ?? createHttpClient({allowedOrigins});
        this._accountsOrigin = String(accountsOrigin).replace(/\/+$/, '');
        this._allowedOrigins = allowedOrigins;
        this._openBrowser = openBrowser ?? (url => Gio.AppInfo.launch_default_for_uri(url, null));
        this._preferredPort = preferredPort;
        this._callbackTimeoutMs = callbackTimeoutMs;
        this._readTimeoutMs = readTimeoutMs;
        this._now = now;
        this._randomBytes = randomBytes;
        this._sha256 = sha256;

        this._activeLogin = null;
        this._refreshPromise = null;
        this._refreshCancel = null;
        this._destroyed = false;
    }

    async login(clientId) {
        if (this._destroyed)
            throw makeError('cancelled', 'Spotify authentication is shut down.');
        if (!isValidClientId(clientId))
            throw makeError('invalid-client-id', 'Enter a valid 32-character Spotify client ID.');

        this.cancelLogin();
        const cleanId = clientId.trim();
        const verifier = generateVerifier(this._randomBytes(48));
        const state = generateState(this._randomBytes(24));
        const challenge = pkceChallenge(verifier, this._sha256(verifier));

        const loginCancel = new Gio.Cancellable();
        const cb = startLoopbackCallback({
            expectedState: state,
            preferredPort: this._preferredPort,
            timeoutMs: this._callbackTimeoutMs,
            readTimeoutMs: this._readTimeoutMs,
            cancellable: loginCancel,
        });
        cb.promise.catch(() => {});
        this._activeLogin = {cb, cancel: () => loginCancel.cancel()};

        try {
            const authUrl = buildAuthorizeUrl({
                accountsOrigin: this._accountsOrigin,
                clientId: cleanId,
                redirectUri: cb.redirectUri,
                state,
                challenge,
                allowedOrigins: this._allowedOrigins,
            });
            await Promise.resolve(this._openBrowser(authUrl));
            const {code} = await cb.promise;
            const resp = await this._http.request({
                method: 'POST',
                url: `${this._accountsOrigin}/api/token`,
                body: encodeForm({
                    grant_type: 'authorization_code',
                    code,
                    redirect_uri: cb.redirectUri,
                    client_id: cleanId,
                    code_verifier: verifier,
                }),
                contentType: 'application/x-www-form-urlencoded',
                cancellable: loginCancel,
            });
            if (resp.status !== 200) {
                const errInfo = parseSpotifyError(resp.status, resp.bodyText);
                throw makeError(errInfo.code, errInfo.message, {status: resp.status});
            }
            let data;
            try {
                data = JSON.parse(resp.bodyText);
            } catch (_e) {
                throw makeError('bad-json', 'Invalid token response from Spotify.');
            }
            if (!data || typeof data.access_token !== 'string' || !data.access_token)
                throw makeError('bad-json', 'Missing access token in Spotify response.');
            const expiresInSec = Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : 3600;
            const bundle = {
                accessToken: data.access_token,
                refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : '',
                expiresAtMs: this._now() + Math.max(60, expiresInSec) * 1000,
                scope: typeof data.scope === 'string' ? data.scope : '',
                tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
            };
            const saveRes = await this._secretStore.save(bundle, loginCancel);
            if (!saveRes.ok)
                throw makeError(saveRes.code, saveRes.message);
            return {ok: true, bundle};
        } finally {
            cb.cancel();
            if (this._activeLogin?.cb === cb)
                this._activeLogin = null;
        }
    }

    cancelLogin() {
        if (!this._activeLogin)
            return;
        const active = this._activeLogin;
        this._activeLogin = null;
        active.cancel();
        active.cb.cancel();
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
        this.cancelLogin();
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
        this.cancelLogin();
        this._refreshCancel?.cancel();
        this._refreshPromise = null;
        if (this._ownsHttp)
            this._http?.destroy?.();
        this._http = null;
    }
}
