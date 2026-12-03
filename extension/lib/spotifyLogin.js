// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Browser sign-in with PKCE. Only Preferences loads this module: it opens the
// browser, listens once on 127.0.0.1 for Spotify's answer, and stores the tokens.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {SpotifyAuth, encodeForm, makeError, readBytesAsync, sha256Bytes} from './spotifyAuth.js';
import {
    CALLBACK_HTML_DENIED, CALLBACK_HTML_ERROR, CALLBACK_HTML_OK, CALLBACK_PATH,
    CALLBACK_PORT, CALLBACK_TIMEOUT_MS, MAX_CALLBACK_REQUEST_BYTES,
    buildAuthorizeUrl, formatHttpResponse, generateState, generateVerifier,
    isValidClientId, parseCallbackRequest, parseSpotifyError, pkceChallenge,
} from './spotifyLogic.js';

const _decoder = new TextDecoder();
const _encoder = new TextEncoder();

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

// Binds only the port the user registered. Any other port would make Spotify
// refuse the sign-in, so a busy port is an error, never a quiet fallback.
// Tests pass 0 for a free port of their own.
function bindLoopbackListener(port) {
    const listener = new Gio.SocketListener();
    const address = new Gio.InetSocketAddress({
        address: Gio.InetAddress.new_loopback(Gio.SocketFamily.IPV4),
        port,
    });
    try {
        const [, effective] = listener.add_address(
            address, Gio.SocketType.STREAM, Gio.SocketProtocol.TCP, null);
        return [listener, effective.get_port()];
    } catch (e) {
        listener.close();
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.ADDRESS_IN_USE)) {
            throw makeError('port-in-use',
                `Port ${port} on 127.0.0.1 is in use. Close the program using it and try again.`,
                {port});
        }
        throw e;
    }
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
    port = CALLBACK_PORT,
    timeoutMs = CALLBACK_TIMEOUT_MS,
    readTimeoutMs = 5000,
    cancellable = null,
} = {}) {
    const [listener, boundPort] = bindLoopbackListener(port);
    const redirectUri = `http://127.0.0.1:${boundPort}${CALLBACK_PATH}`;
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
            // GLib holds the cancellable's lock while its handler runs, so
            // disconnecting from inside it would deadlock. It has fired once
            // and belongs to this sign-in alone, so the handler can stay.
            if (!inCancelCallback)
                cancellable.disconnect(sig);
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

                const parsed = parseCallbackRequest(req.text, CALLBACK_PATH, expectedState, boundPort);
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
        port: boundPort,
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

export class SpotifySignIn extends SpotifyAuth {
    constructor({
        openBrowser = null,
        port = CALLBACK_PORT,
        callbackTimeoutMs = CALLBACK_TIMEOUT_MS,
        readTimeoutMs = 5000,
        randomBytes = readRandomBytes,
        sha256 = sha256Bytes,
        ...options
    } = {}) {
        super(options);
        this._openBrowser = openBrowser ?? (url => Gio.AppInfo.launch_default_for_uri(url, null));
        this._port = port;
        this._callbackTimeoutMs = callbackTimeoutMs;
        this._readTimeoutMs = readTimeoutMs;
        this._randomBytes = randomBytes;
        this._sha256 = sha256;
        this._activeLogin = null;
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
            port: this._port,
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

    logout() {
        this.cancelLogin();
        return super.logout();
    }

    destroy() {
        this.cancelLogin();
        super.destroy();
    }
}
