// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {SpotifyAuth, createHttpClient, sha256Bytes} from '../extension/lib/spotifyAuth.js';
import {SpotifySignIn, startLoopbackCallback} from '../extension/lib/spotifyLogin.js';
import {SpotifyClient} from '../extension/lib/spotifyClient.js';
import {SpotifySecretStore} from '../extension/lib/spotifySecret.js';
import {
    MAX_QUEUE_ITEMS, REDIRECT_URI, base64UrlEncode,
} from '../extension/lib/spotifyLogic.js';
import {check, equal, finish, sleep, until} from './support/check.js';

const CLIENT_ID = '0123456789abcdef0123456789abcdef';
const TRACK1 = {
    trackId: '/com/spotify/track/1111111111111111111111',
    title: 'First Song',
    artist: 'Coast',
    url: 'https://open.spotify.com/track/1111111111111111111111',
};
const TRACK2 = {
    trackId: '/com/spotify/track/2222222222222222222222',
    title: 'Second Song',
    artist: 'Harbour',
    url: 'https://open.spotify.com/track/2222222222222222222222',
};
const SPOTIFY_PLAYER = {
    busName: 'org.mpris.MediaPlayer2.spotify',
    desktopEntry: 'spotify',
};

function makeSettings(initial = {}) {
    const vals = {
        'spotify-client-id': initial['spotify-client-id'] ?? '',
        'spotify-connected': initial['spotify-connected'] ?? false,
        'spotify-auth-rev': initial['spotify-auth-rev'] ?? 0,
    };
    const handlers = new Map();
    let nextId = 1;
    const notify = key => {
        for (const [id, entry] of [...handlers]) {
            if (entry.sig === `changed::${key}` || entry.sig === 'changed')
                entry.fn(null, key);
        }
    };
    return {
        get_string: k => vals[k] ?? '',
        set_string(k, v) {
            vals[k] = v;
            notify(k);
        },
        get_boolean: k => Boolean(vals[k]),
        set_boolean(k, v) {
            vals[k] = Boolean(v);
            notify(k);
        },
        get_uint64: k => vals[k] ?? 0,
        set_uint64(k, v) {
            vals[k] = v;
            notify(k);
        },
        connect(sig, fn) {
            const id = nextId++;
            handlers.set(id, {sig, fn});
            return id;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        dump: () => ({...vals}),
    };
}

function makeFakeSecretBacking() {
    let stored = null;
    let mode = 'ok'; // 'ok' | 'locked' | 'unavailable'
    const counts = {store: 0, lookup: 0, clear: 0};
    const store = new SpotifySecretStore({
        async store(val) {
            counts.store++;
            if (mode === 'locked')
                throw new Error('Cannot create item in locked collection');
            if (mode === 'unavailable')
                throw new Error('org.freedesktop.secrets service unknown');
            stored = val;
            return true;
        },
        async lookup() {
            counts.lookup++;
            if (mode === 'locked')
                throw new Error('Collection locked');
            if (mode === 'unavailable')
                throw new Error('No secret service');
            return stored;
        },
        async clear() {
            counts.clear++;
            stored = null;
            return true;
        },
    });
    return {
        store,
        counts,
        getRaw: () => stored,
        setRaw: v => { stored = v; },
        setMode: m => { mode = m; },
    };
}

async function rawLoopbackExchange(port, rawRequest, readResponse = true) {
    const client = new Gio.SocketClient();
    const conn = await new Promise((resolve, reject) => {
        client.connect_to_host_async(`127.0.0.1:${port}`, port, null, (c, res) => {
            try {
                resolve(c.connect_to_host_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
    const out = conn.get_output_stream();
    const inp = conn.get_input_stream();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    if (rawRequest) {
        await new Promise((resolve, reject) => {
            out.write_bytes_async(new GLib.Bytes(enc.encode(rawRequest)),
                GLib.PRIORITY_DEFAULT, null, (s, res) => {
                    try {
                        resolve(s.write_bytes_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }
    let respText = '';
    if (readResponse) {
        while (true) {
            const bytes = await new Promise((resolve, reject) => {
                inp.read_bytes_async(8192, GLib.PRIORITY_DEFAULT, null, (s, res) => {
                    try {
                        resolve(s.read_bytes_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            const data = bytes.get_data();
            if (!data || data.length === 0)
                break;
            respText += dec.decode(data);
        }
    }
    conn.close(null);
    return respText;
}

function parseFormBody(msg) {
    const bytes = msg.get_request_body().flatten().get_data();
    const text = new TextDecoder().decode(bytes);
    const out = Object.create(null);
    for (const pair of text.split('&')) {
        if (!pair)
            continue;
        const idx = pair.indexOf('=');
        const k = decodeURIComponent(idx >= 0 ? pair.slice(0, idx) : pair);
        const v = decodeURIComponent(idx >= 0 ? pair.slice(idx + 1) : '');
        out[k] = v;
    }
    return out;
}

function parseUriParams(url) {
    const uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
    const params = GLib.Uri.parse_params(uri.get_query() ?? '', -1, '&', GLib.UriParamsFlags.NONE);
    return {port: uri.get_port(), params};
}

// Start two local servers: fake Spotify (accounts+api) and a separate evil redirect target.
const requests = [];
const evilRequests = [];
const heldMsgs = new Set();
let customHandler = null;

function holdMsg(srv, msg) {
    heldMsgs.add(msg);
    srv.pause_message(msg);
}

function releaseMsg(srv, msg) {
    if (heldMsgs.delete(msg))
        srv.unpause_message(msg);
}

const mainServer = new Soup.Server();
mainServer.add_handler(null, (srv, msg, path, query) => {
    const method = msg.get_method();
    const headers = msg.get_request_headers();
    const auth = headers.get_one('Authorization') ?? '';
    const rec = {method, path, query: query ?? {}, auth, form: null};
    if (method === 'POST')
        rec.form = parseFormBody(msg);
    requests.push(rec);
    if (customHandler) {
        const handled = customHandler(srv, msg, path, query ?? {}, rec);
        if (handled)
            return;
    }
    msg.set_status(404, null);
    msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('{}'));
});
mainServer.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const origin = mainServer.get_uris()[0].to_string().replace(/\/$/, '');

const evilServer = new Soup.Server();
evilServer.add_handler(null, (_srv, msg, path) => {
    evilRequests.push({path, auth: msg.get_request_headers().get_one('Authorization') ?? ''});
    msg.set_status(200, null);
    msg.set_response('text/plain', Soup.MemoryUse.COPY, new TextEncoder().encode('stolen'));
});
evilServer.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const evilOrigin = evilServer.get_uris()[0].to_string().replace(/\/$/, '');

const limitListener = new Gio.SocketListener();
const [, limitAddr] = limitListener.add_address(
    new Gio.InetSocketAddress({address: Gio.InetAddress.new_loopback(Gio.SocketFamily.IPV4), port: 0}),
    Gio.SocketType.STREAM, Gio.SocketProtocol.TCP, null);
const limitOrigin = `http://127.0.0.1:${limitAddr.get_port()}`;
const limitCancel = new Gio.Cancellable();
const limitRequests = [];
(async () => {
    const body = '{"error":{"status":429,"reason":"QUOTA_EXCEEDED","message":"Quota exceeded"}}';
    const resp = [
        'HTTP/1.1 429 Too Many Requests',
        'Retry-After: 10',
        'Content-Type: application/json',
        `Content-Length: ${new TextEncoder().encode(body).length}`,
        'Connection: close',
        '',
        body,
    ].join('\r\n');
    while (!limitCancel.is_cancelled()) {
        let conn;
        try {
            conn = await new Promise((resolve, reject) => {
                limitListener.accept_async(limitCancel, (l, res) => {
                    try {
                        resolve(l.accept_finish(res)[0]);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        } catch (_e) {
            break;
        }
        limitRequests.push(true);
        const inp = conn.get_input_stream();
        const out = conn.get_output_stream();
        try {
            await new Promise(resolve => inp.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, limitCancel, () => resolve()));
            await new Promise(resolve => out.write_bytes_async(
                new GLib.Bytes(new TextEncoder().encode(resp)),
                GLib.PRIORITY_DEFAULT, limitCancel, () => resolve()));
        } catch (_e) {
            // Connection cancelled during teardown.
        }
        conn.close(null);
    }
})();

const allowedOrigins = [origin, limitOrigin];

async function main() {
// ------------------------------------------------------------------ Case 1: Zero work when logged out
{
    requests.length = 0;
    const settings = makeSettings({'spotify-client-id': CLIENT_ID, 'spotify-connected': false});
    const secret = makeFakeSecretBacking();
    const http = createHttpClient({allowedOrigins, timeoutMs: 2000});
    const auth = new SpotifyAuth({secretStore: secret.store, http, accountsOrigin: origin, allowedOrigins});
    const client = new SpotifyClient({settings, secretStore: secret.store, auth, http, apiOrigin: origin});

    client.setTrack(SPOTIFY_PLAYER, TRACK1);
    client.setCardOpen(true);
    client.setQueueOpen(true);
    const liked = await client.toggleLike();
    await sleep(60);
    check(!liked && !client.available, 'logged out: Spotify controls stay unavailable');
    equal(requests.length, 0, 'logged out: zero network requests fired');
    equal(secret.counts.lookup, 0, 'logged out: zero secret-store lookups performed');

    // Production client (no injected transport) stays completely lazy when logged out.
    const lazyClient = new SpotifyClient({settings});
    lazyClient.setTrack(SPOTIFY_PLAYER, TRACK1);
    lazyClient.setCardOpen(true);
    check(!lazyClient.available && lazyClient._http === null && lazyClient._auth === null &&
        lazyClient._secretStore === null, 'logged out lazy client creates zero transport objects');
    lazyClient.destroy();

    client.destroy();
    auth.destroy();
    http.destroy();
}

// ------------------------------------------------------------------ Case 2 & 3: PKCE login + loopback hardening
{
    requests.length = 0;
    const secret = makeFakeSecretBacking();
    const http = createHttpClient({allowedOrigins, timeoutMs: 2000});
    let capturedAuthUrl = '';
    const auth = new SpotifySignIn({
        secretStore: secret.store,
        http,
        accountsOrigin: origin,
        allowedOrigins,
        callbackTimeoutMs: 2000,
        openBrowser: url => { capturedAuthUrl = url; },
    });

    customHandler = (_srv, msg, path, _q, rec) => {
        if (path === '/api/token') {
            check(!('client_secret' in rec.form), 'PKCE token exchange sends no client_secret');
            check(rec.form.grant_type === 'authorization_code' && rec.form.code === 'auth_code_99',
                'token exchange sends authorization_code and code');
            const expectedChallenge = base64UrlEncode(sha256Bytes(rec.form.code_verifier));
            const urlChallenge = parseUriParams(capturedAuthUrl).params.code_challenge;
            check(expectedChallenge === urlChallenge, 'verifier matches S256 code_challenge');
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(JSON.stringify({
                access_token: 'access_init',
                refresh_token: 'refresh_init',
                expires_in: 3600,
                scope: 'user-library-read user-library-modify user-read-currently-playing',
                token_type: 'Bearer',
            })));
            return true;
        }
        return false;
    };

    const loginPromise = auth.login(CLIENT_ID);
    await until(() => capturedAuthUrl !== '');
    const parsedParams = parseUriParams(capturedAuthUrl).params;
    const redirectUri = parsedParams.redirect_uri;
    const state = parsedParams.state;
    const cbPort = parseUriParams(redirectUri).port;
    equal(redirectUri, REDIRECT_URI, 'sign-in uses the registered fixed Redirect URI');

    // Favicon must be ignored and leave callback alive.
    const favResp = await rawLoopbackExchange(cbPort, 'GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    check(favResp.startsWith('HTTP/1.1 404'), 'favicon request returns 404 without consuming listener');

    // Valid callback with injected XSS-looking code must NEVER reflect code into HTML.
    const cbResp = await rawLoopbackExchange(cbPort,
        `GET /callback?code=auth_code_99&state=${encodeURIComponent(state)}&extra=%3Cscript%3Ealert(1)%3C%2Fscript%3E HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    check(cbResp.startsWith('HTTP/1.1 200'), 'valid callback returns 200');
    check(!cbResp.includes('auth_code_99') && !cbResp.includes('<script>'),
        'callback HTML is plain static page echoing no input');

    const res = await loginPromise;
    check(res.ok && res.bundle.accessToken === 'access_init', 'login returns stored token bundle');
    check(secret.getRaw()?.includes('access_init'), 'tokens persisted only in Secret Service');

    // Replay against closed listener must fail connection cleanly.
    let replayFailed = false;
    try {
        await rawLoopbackExchange(cbPort, `GET /callback?code=replay&state=${encodeURIComponent(state)} HTTP/1.1\r\n\r\n`);
    } catch (_e) {
        replayFailed = true;
    }
    check(replayFailed, 'replay against single-shot callback fails after listener closes');

    auth.destroy();
    http.destroy();
}

// Loopback edge cases: bad state, denial, 413 oversized, 408 timeout, busy port, cancel
{
    // Bad state
    const cb1 = startLoopbackCallback({expectedState: 'expected_state_0123456', port: 0, timeoutMs: 2000});
    const cb1Result = cb1.promise.then(() => null, e => e);
    const r1 = await rawLoopbackExchange(cb1.port,
        `GET /callback?code=abc&state=wrong_state_01234567 HTTP/1.1\r\nHost: 127.0.0.1:${cb1.port}\r\n\r\n`);
    check(r1.startsWith('HTTP/1.1 400'), 'bad state returns HTTP 400');
    const err1 = await cb1Result;
    equal(err1?.code, 'bad-state', 'bad state rejects with bad-state');

    // User denial
    const cb2 = startLoopbackCallback({expectedState: 'expected_state_0123456', port: 0, timeoutMs: 2000});
    const cb2Result = cb2.promise.then(() => null, e => e);
    const r2 = await rawLoopbackExchange(cb2.port,
        `GET /callback?error=access_denied&state=expected_state_0123456 HTTP/1.1\r\nHost: 127.0.0.1:${cb2.port}\r\n\r\n`);
    check(r2.startsWith('HTTP/1.1 200') && r2.includes('cancelled'), 'access_denied shows cancelled HTML');
    const err2 = await cb2Result;
    equal(err2?.code, 'access-denied', 'access_denied rejects with access-denied');

    // Oversized (> 8 KiB) rejected with 413, slow client rejected with 408 without blocking
    // concurrent valid callback, and POST / foreign Host do not consume listener.
    const cb3 = startLoopbackCallback({
        expectedState: 'expected_state_0123456', port: 0, timeoutMs: 2000, readTimeoutMs: 120,
    });
    const cb3Promise = cb3.promise;
    const hugeHeader = `GET /callback?code=${'x'.repeat(9000)} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;
    const r3 = await rawLoopbackExchange(cb3.port, hugeHeader);
    check(r3.startsWith('HTTP/1.1 413'), 'oversized callback receives 413');
    const rBadHost = await rawLoopbackExchange(cb3.port,
        'GET /callback?code=abc&state=expected_state_0123456 HTTP/1.1\r\nHost: evil.example\r\n\r\n');
    check(rBadHost.startsWith('HTTP/1.1 400'), 'foreign Host receives 400 without consuming listener');
    const rPost = await rawLoopbackExchange(cb3.port,
        `POST /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1:${cb3.port}\r\n\r\n`);
    check(rPost.startsWith('HTTP/1.1 405'), 'POST /favicon.ico returns 405 without aborting login');
    const slowPending = rawLoopbackExchange(cb3.port, '', true);
    const validWhileSlow = await rawLoopbackExchange(cb3.port,
        `GET /callback?code=fast_code&state=expected_state_0123456 HTTP/1.1\r\nHost: 127.0.0.1:${cb3.port}\r\n\r\n`);
    check(validWhileSlow.startsWith('HTTP/1.1 200') && (await cb3Promise).code === 'fast_code',
        'concurrent stalled socket does not block valid callback');
    await slowPending;

    // A busy port is an error. Falling back to another port would send Spotify
    // a Redirect URI the user never registered.
    const occupier = new Gio.SocketListener();
    const [, occupiedAddr] = occupier.add_address(
        new Gio.InetSocketAddress({address: Gio.InetAddress.new_loopback(Gio.SocketFamily.IPV4), port: 0}),
        Gio.SocketType.STREAM, Gio.SocketProtocol.TCP, null);
    const occupiedPort = occupiedAddr.get_port();
    let busyErr = null;
    try {
        startLoopbackCallback({expectedState: 'expected_state_0123456', port: occupiedPort, timeoutMs: 2000});
    } catch (e) {
        busyErr = e;
    }
    check(busyErr?.code === 'port-in-use' && busyErr.port === occupiedPort,
        'a busy callback port fails clearly instead of moving to another port');
    occupier.close();
}

// Disable / cancel during login + locked/unavailable keyring
{
    const secret = makeFakeSecretBacking();
    const http = createHttpClient({allowedOrigins, timeoutMs: 2000});
    const auth = new SpotifySignIn({
        secretStore: secret.store,
        http,
        accountsOrigin: origin,
        allowedOrigins,
        port: 0,
        callbackTimeoutMs: 2000,
        openBrowser: () => {},
    });
    const pending = auth.login(CLIENT_ID);
    await sleep(30);
    auth.cancelLogin();
    let cancelErr = null;
    try {
        await pending;
    } catch (e) {
        cancelErr = e;
    }
    equal(cancelErr?.code, 'cancelled', 'cancelLogin stops in-flight login cleanly');

    // Locked keyring
    secret.setMode('locked');
    customHandler = (_srv, msg, path) => {
        if (path === '/api/token') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(JSON.stringify({
                access_token: 'temp_tok', refresh_token: 'temp_ref', expires_in: 3600,
            })));
            return true;
        }
        return false;
    };
    const settings = makeSettings({'spotify-client-id': CLIENT_ID, 'spotify-connected': false});
    const authLocked = new SpotifySignIn({
        secretStore: secret.store,
        http,
        accountsOrigin: origin,
        allowedOrigins,
        port: 0,
        callbackTimeoutMs: 2000,
        openBrowser: url => {
            const {params} = parseUriParams(url);
            const p = parseUriParams(params.redirect_uri).port;
            rawLoopbackExchange(p,
                `GET /callback?code=c1&state=${encodeURIComponent(params.state)} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n\r\n`)
                .catch(() => {});
        },
    });
    let lockErr = null;
    try {
        await authLocked.login(CLIENT_ID);
    } catch (e) {
        lockErr = e;
    }
    equal(lockErr?.code, 'keyring-locked', 'locked keyring rejects login without file fallback');
    check(secret.getRaw() === null && !settings.get_boolean('spotify-connected'),
        'locked keyring stores nothing and keeps connected false');

    auth.destroy();
    authLocked.destroy();
    http.destroy();
}

// ------------------------------------------------------------------ Cases 5..11: Client & API flows
{
    let clockNow = 1000000;
    const settings = makeSettings({
        'spotify-client-id': CLIENT_ID,
        'spotify-connected': true,
        'spotify-auth-rev': 1,
    });
    const secret = makeFakeSecretBacking();
    secret.setRaw(JSON.stringify({
        accessToken: 'tok_valid',
        refreshToken: 'ref_1',
        expiresAtMs: clockNow + 3600000,
    }));

    const http = createHttpClient({allowedOrigins, timeoutMs: 250, maxBytes: 4096});
    const auth = new SpotifyAuth({
        secretStore: secret.store, http, accountsOrigin: origin, allowedOrigins,
        now: () => clockNow,
    });
    // Stands in for Artwork: records each cover load, and can hold one open.
    const coverLoads = [];
    let holdCovers = null;
    const fakeArtwork = {
        load(url, size) {
            coverLoads.push({url, size});
            const result = {pixbuf: {url}};
            if (!holdCovers)
                return Promise.resolve(result);
            return new Promise(resolve => holdCovers.push(() => resolve(result)));
        },
        destroy() {},
    };
    const client = new SpotifyClient({
        settings, secretStore: secret.store, auth, http, apiOrigin: origin, now: () => clockNow,
        imageOrigins: ['https://img.test'], artwork: fakeArtwork, queueRetryMs: [30, 30, 30],
    });
    const coverEvents = [];
    client.connect('queue-cover', (_c, url) => coverEvents.push(url));

    // Helper handlers
    let containsResp = [false];
    let likeStatus = 200;
    let queueMode = 'ok';
    const ID1 = '1111111111111111111111';
    const ID2 = '2222222222222222222222';

    customHandler = (srv, msg, path, _query) => {
        if (path === '/v1/me/library/contains') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify(containsResp)));
            return true;
        }
        if (path === '/v1/me/library') {
            msg.set_status(likeStatus, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(likeStatus === 200 ? '{}' : '{"error":{"status":403,"message":"Forbidden"}}'));
            return true;
        }
        if (path === '/v1/me/player/queue') {
            if (queueMode === 'ok') {
                const queue = Array.from({length: 20}, (_, i) => ({
                    id: `q${i}`, uri: `spotify:track:q${i}`, type: 'track', name: `Next ${i}`, artists: [{name: 'Band'}],
                    album: {images: [{url: `https://img.test/q${i % 5}`, width: 64}]},
                }));
                msg.set_status(200, null);
                msg.set_response('application/json', Soup.MemoryUse.COPY,
                    new TextEncoder().encode(JSON.stringify({
                        currently_playing: {id: ID1, type: 'track'}, queue,
                    })));
            } else if (queueMode === 'bad-json') {
                msg.set_status(200, null);
                msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('{bad'));
            } else if (queueMode === 'oversized') {
                msg.set_status(200, null);
                msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('x'.repeat(10000)));
            } else if (queueMode === 'slow') {
                holdMsg(srv, msg);
            } else if (queueMode === 'server-error') {
                msg.set_status(500, null);
                msg.set_response('application/json', Soup.MemoryUse.COPY,
                    new TextEncoder().encode('{"error":{"status":500,"message":"Upstream failure"}}'));
            } else if (queueMode === 'redirect') {
                msg.set_status(302, null);
                msg.get_response_headers().append('Location', `${evilOrigin}/steal`);
            }
            return true;
        }
        return false;
    };

    // Disallowed host rejected upfront before opening any connection
    let hostErr = null;
    try {
        await http.request({method: 'GET', url: `${evilOrigin}/v1/me/library`});
    } catch (e) {
        hostErr = e;
    }
    equal(hostErr?.code, 'disallowed-origin', 'http client rejects disallowed origins');
    equal(evilRequests.length, 0, 'disallowed origin receives zero requests');

    // Non-Spotify players, ads, podcasts, and local files stay unavailable with zero requests
    requests.length = 0;
    for (const [p, t, label] of [
        [{busName: 'org.mpris.MediaPlayer2.vlc', desktopEntry: 'vlc'}, TRACK1, 'non-Spotify player'],
        [SPOTIFY_PLAYER, {trackId: '/com/spotify/ad/1111111111111111111111', title: 'Ad'}, 'Spotify ad'],
        [SPOTIFY_PLAYER, {trackId: '/com/spotify/episode/1111111111111111111111', title: 'Podcast'}, 'Spotify episode'],
        [SPOTIFY_PLAYER, {trackId: '/com/spotify/local/file.mp3', title: 'Local'}, 'Spotify local file'],
    ]) {
        client.setTrack(p, t);
        client.setCardOpen(true);
        check(!client.available, `${label}: Spotify controls hidden`);
    }
    client.setCardOpen(false);
    equal(requests.length, 0, 'non-track items and other players trigger zero requests');

    // Queue closed by default: opening card fetches contains ONLY, not queue.
    requests.length = 0;
    client.setTrack(SPOTIFY_PLAYER, TRACK1);
    client.setCardOpen(true);
    await until(() => client.liked === false);
    check(requests.some(r => r.path === '/v1/me/library/contains') &&
        !requests.some(r => r.path === '/v1/me/player/queue'),
    'card open checks Like only and leaves queue closed');

    // Opening queue fetches bounded items
    requests.length = 0;
    client.setQueueOpen(true);
    await until(() => !client.queueLoading && client.queue.length === MAX_QUEUE_ITEMS);
    equal(client.queue.length, MAX_QUEUE_ITEMS, `queue bounded to ${MAX_QUEUE_ITEMS} items`);

    // Covers: each album's art loads once, at 64 px, and only while the queue is open.
    await until(() => coverEvents.length === 5);
    equal(coverLoads.map(l => l.url).sort(), [0, 1, 2, 3, 4].map(i => `https://img.test/q${i}`),
        'each queued album cover loads once');
    check(coverLoads.every(l => l.size === 64), 'queue covers load at 64 px');
    equal(client.queueCover('https://img.test/q3')?.url, 'https://img.test/q3',
        'a loaded cover is available to the card');
    coverLoads.length = 0;
    coverEvents.length = 0;
    client.setQueueOpen(false);
    client.setQueueOpen(true);
    await until(() => !client.queueLoading && client.queue.length === MAX_QUEUE_ITEMS);
    await sleep(30);
    check(coverLoads.length === 0 && client.queueCover('https://img.test/q0'),
        'reopening the queue reuses covers already loaded');

    // A cover still loading when the queue closes is dropped.
    client.setCardOpen(false);
    check(client.queueCover('https://img.test/q0') === null, 'closing the card drops queue covers');
    holdCovers = [];
    client.setCardOpen(true);
    client.setQueueOpen(true);
    await until(() => holdCovers.length === 1);
    client.setQueueOpen(false);
    holdCovers.shift()();
    await sleep(30);
    check(coverEvents.length === 0 && client.queueCover('https://img.test/q0') === null,
        'a cover that arrives after the queue closed is ignored');
    holdCovers = null;
    client.setQueueOpen(true);
    await until(() => coverEvents.length === 5);
    await until(() => client.liked !== null);

    // Optimistic Like + burst + undo on 403
    likeStatus = 200;
    const okLike = await client.toggleLike();
    check(okLike && client.liked === true && client.burst === true, 'optimistic Like succeeds with burst');
    check(requests.some(r => r.method === 'PUT' && r.path === '/v1/me/library'),
        'save uses PUT /v1/me/library');

    likeStatus = 403;
    const failUnlike = await client.toggleLike();
    check(!failUnlike && client.liked === true && !client.burst && client.statusMessage.length > 0,
        'failed Unlike reverts liked back to true and clears burst');

    // Oversized & bad JSON & slow timeout & 500 server error & blocked redirect on queue
    for (const mode of ['bad-json', 'oversized', 'slow', 'server-error', 'redirect']) {
        queueMode = mode;
        client.setQueueOpen(false);
        client.setQueueOpen(true);
        await until(() => !client.queueLoading, 1500);
        check(client.statusMessage.length > 0, `queue handles ${mode} safely`);
    }
    equal(evilRequests.length, 0, 'blocked 302 redirect never leaks Authorization to other host');

    // Spotify's servers lag the player: the queue is asked for again until it
    // reports the playing track, and "empty" is never shown meanwhile.
    {
        const ID7 = '7777777777777777777777';
        const ID8 = '8888888888888888888888';
        const queueReqs = () => requests.filter(r => r.path === '/v1/me/player/queue').length;
        const item = (id, n) => ({id, uri: `spotify:track:${id}`, type: 'track', name: n, artists: [{name: 'B'}]});
        const NEXT = [item('n000000000000000000001', 'Up A'), item('n000000000000000000002', 'Up B')];
        let responder = () => ({});
        const mainHandler = customHandler;
        customHandler = (srv, msg, path, q, rec) => {
            if (path !== '/v1/me/player/queue')
                return mainHandler(srv, msg, path, q, rec);
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify(responder(queueReqs()))));
            return true;
        };
        const reopen = () => {
            client.setQueueOpen(false);
            client.setQueueOpen(true);
        };
        const TRACK7 = {trackId: `/com/spotify/track/${ID7}`, title: 'Lag', artist: 'Test'};
        const TRACK8 = {trackId: `/com/spotify/track/${ID8}`, title: 'Lag 2', artist: 'Test'};
        client.setTrack(SPOTIFY_PLAYER, TRACK7);
        client.setQueueOpen(false);

        // a. wrong track, then null, then the right track
        requests.length = 0;
        const seen = [];
        responder = n => {
            if (n === 1)
                return {currently_playing: {id: ID8, type: 'track'}, queue: [item('o000000000000000000001', 'Old')]};
            if (n === 2)
                return {currently_playing: null, queue: []};
            return {currently_playing: {id: ID7, type: 'track'}, queue: NEXT};
        };
        const seenId = client.connect('changed', () => seen.push([client.queueLoading, client.queue.length]));
        reopen();
        check(client.queueLoading, 'lagging queue: loading while the first reply is awaited');
        await until(() => !client.queueLoading);
        equal(queueReqs(), 3, 'lagging queue: refetched until the playing track appears');
        equal(client.queue.map(r => r.title ?? r.name), ['Up A', 'Up B'], 'lagging queue: ends with the right queue');
        check(!client.queueWaiting && client.statusMessage === '', 'lagging queue: not waiting once it arrives');
        check(!seen.some(([loading, n]) => !loading && n === 0), 'lagging queue: never exposes an empty queue');
        client.disconnect(seenId);

        // b. nothing playing, empty queue every time
        requests.length = 0;
        responder = () => ({currently_playing: null, queue: []});
        reopen();
        await until(() => !client.queueLoading, 1500);
        equal(queueReqs(), 4, 'waiting queue: one fetch plus every retry');
        check(client.queue.length === 0 && client.queueWaiting && client.statusMessage === '',
            'waiting queue: empty and marked waiting after the retries');

        // c. relinked track: id never matches, queue is not empty
        requests.length = 0;
        responder = () => ({currently_playing: {id: ID8, type: 'track'}, queue: NEXT});
        reopen();
        await until(() => !client.queueLoading, 1500);
        equal(queueReqs(), 4, 'relinked queue: retries before giving up');
        check(client.queue.length === 2 && !client.queueWaiting, 'relinked queue: shown, not waiting');

        // d. closing the queue, closing the card and destroy cancel a pending retry
        const slow = new SpotifyClient({
            settings, secretStore: secret.store, auth, http, apiOrigin: origin, now: () => clockNow,
            imageOrigins: ['https://img.test'], artwork: fakeArtwork, queueRetryMs: [60, 60, 60],
        });
        const pending = async (c, label, cancelIt) => {
            requests.length = 0;
            responder = () => ({currently_playing: null, queue: []});
            c.setTrack(SPOTIFY_PLAYER, TRACK7);
            c.setCardOpen(true);
            c.setQueueOpen(true);
            await until(() => queueReqs() === 1 && c._queueRetryId !== 0);
            check(c.queueLoading, `${label}: loading while a retry is pending`);
            cancelIt(c);
            await sleep(200);
            equal(queueReqs(), 1, `${label}: no queue request after cancelling`);
        };
        await pending(slow, 'closing the queue', c => c.setQueueOpen(false));
        await pending(slow, 'closing the card', c => c.setCardOpen(false));
        await pending(slow, 'destroy', c => c.destroy());

        // e. a track change during a retry resets waiting and targets the new track
        requests.length = 0;
        responder = () => ({currently_playing: null, queue: []});
        client.setTrack(SPOTIFY_PLAYER, TRACK7);
        reopen();
        await until(() => !client.queueLoading, 1500);
        check(client.queueWaiting, 'track change: waiting before the change');
        requests.length = 0;
        responder = n => (n === 1
            ? {currently_playing: {id: ID7, type: 'track'}, queue: []}
            : {currently_playing: {id: ID8, type: 'track'}, queue: NEXT});
        reopen();
        await until(() => queueReqs() === 1);
        client.setTrack(SPOTIFY_PLAYER, TRACK8);
        check(!client.queueWaiting && client.queue.length === 0, 'track change: waiting reset');
        await until(() => !client.queueLoading && client.queue.length === 2, 1500);
        check(!client.queueWaiting && client.queue.length === 2, 'track change: new queue fetched for the new track');

        // f. Spotify drops a paused session; pressing play asks for the queue again
        requests.length = 0;
        responder = () => ({currently_playing: null, queue: []});
        client.setTrack(SPOTIFY_PLAYER, TRACK7);
        reopen();
        await until(() => !client.queueLoading, 1500);
        check(client.queueWaiting, 'paused: waiting while Spotify reports nothing playing');
        requests.length = 0;
        responder = () => ({currently_playing: {id: ID7, type: 'track'}, queue: NEXT});
        client.setTrack({...SPOTIFY_PLAYER, status: 'Paused'}, TRACK7);
        await sleep(100);
        equal(queueReqs(), 0, 'paused: no queue request while still paused');
        client.setTrack({...SPOTIFY_PLAYER, status: 'Playing'}, TRACK7);
        await until(() => !client.queueLoading && client.queue.length === 2, 1500);
        check(!client.queueWaiting, 'paused: pressing play loads the queue');
        equal(queueReqs(), 1, 'paused: one queue request on resume');
        client.setTrack({...SPOTIFY_PLAYER, status: 'Playing'}, TRACK7);
        await sleep(100);
        equal(queueReqs(), 1, 'paused: no further request while it keeps playing');

        client.setQueueOpen(false);
        client.setTrack(SPOTIFY_PLAYER, TRACK1);
        customHandler = mainHandler;
    }

    // Queue jump via MPRIS Next stepping: suppresses intermediate HTTP requests,
    // prevents double-click overshoot, handles duplicates/retargeting, and cancels cleanly.
    {
        const jid = n => `j${String(n).padStart(21, '0')}`;
        const mkTrack = n => ({trackId: `/com/spotify/track/${jid(n)}`, title: `Jump ${n}`, artist: 'Test'});
        const makeQ = ids => ids.map(id => ({
            id, uri: `spotify:track:${id}`, type: 'track', name: `Song ${id}`, artists: [{name: 'B'}],
        }));
        let activeQueue = [];
        let activeCurrent = jid(0);
        const origHandler = customHandler;
        customHandler = (srv, msg, path, q, rec) => {
            if (path === '/v1/me/player/queue') {
                msg.set_status(200, null);
                msg.set_response('application/json', Soup.MemoryUse.COPY,
                    new TextEncoder().encode(JSON.stringify({
                        currently_playing: {id: activeCurrent, type: 'track'},
                        queue: activeQueue,
                    })));
                return true;
            }
            if (path === '/v1/me/library/contains') {
                msg.set_status(200, null);
                msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('[false]'));
                return true;
            }
            return origHandler(srv, msg, path, q, rec);
        };
        const jc = new SpotifyClient({
            settings, secretStore: secret.store, auth, http, apiOrigin: origin, now: () => clockNow,
            imageOrigins: ['https://img.test'], artwork: fakeArtwork,
            queueRetryMs: [20, 20], jumpPaceMs: 12, jumpTimeoutMs: 120,
        });
        const apiHits = () => requests.filter(r =>
            r.path === '/v1/me/library/contains' || r.path === '/v1/me/player/queue').length;

        // a. Row 0: single step + fast double-click stays 1 step
        activeCurrent = jid(0);
        activeQueue = makeQ([jid(1), jid(2), jid(3), jid(4)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(0));
        jc.setCardOpen(true);
        jc.setQueueOpen(true);
        await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 4);
        requests.length = 0;
        let steps = 0;
        check(jc.jumpToQueueIndex(0, () => {
            steps++;
            return true;
        }), 'queue jump: starts row 0 jump');
        check(jc.queueJumping && jc.queueJumpIndex === 0, 'queue jump: exposes active target index');
        check(jc.jumpToQueueIndex(0, () => {
            steps++;
            return true;
        }), 'queue jump: double-clicking active target is a noop');
        equal(steps, 1, 'queue jump: double-click does not issue a second Next');
        activeCurrent = jid(1);
        activeQueue = makeQ([jid(2), jid(3), jid(4)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(1));
        await until(() => !jc.likeLoading && !jc.queueLoading);
        check(!jc.queueJumping && jc.queueJumpIndex === -1, 'queue jump: clears state on landing');
        equal(apiHits(), 2, 'queue jump: fetches Like and Queue once after row 0 landing');

        // b. Row 2: 3 steps, zero intermediate API hits, ignores repeated same-track updates
        requests.length = 0;
        steps = 0;
        jc.jumpToQueueIndex(2, () => {
            steps++;
            return true;
        });
        equal(steps, 1, 'multi-step jump: issues step 1 immediately');
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(1)); // same track metadata update
        await sleep(30);
        equal(steps, 1, 'multi-step jump: ignores duplicate same-track update');
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(2)); // intermediate 1
        equal(apiHits(), 0, 'multi-step jump: suppresses API requests on intermediate track 1');
        await until(() => steps === 2, 500);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(3)); // intermediate 2
        equal(apiHits(), 0, 'multi-step jump: suppresses API requests on intermediate track 2');
        await until(() => steps === 3, 500);
        activeCurrent = jid(4);
        activeQueue = makeQ([jid(5), jid(6)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(4)); // landed
        await until(() => !jc.likeLoading && !jc.queueLoading);
        check(!jc.queueJumping && steps === 3 && apiHits() === 2,
            `multi-step jump: lands after 3 steps with 1 Like + 1 Queue fetch (steps=${steps}, hits=${apiHits()})`);

        // c. Duplicate ID in queue does not stop early on first copy
        activeCurrent = jid(10);
        activeQueue = makeQ([jid(11), jid(12), jid(11)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(10));
        await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 3);
        requests.length = 0;
        steps = 0;
        jc.jumpToQueueIndex(2, () => {
            steps++;
            return true;
        });
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(11)); // first copy
        check(jc.queueJumping, 'duplicate jump: keeps going past first matching ID');
        await until(() => steps === 2, 500);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(12));
        await until(() => steps === 3, 500);
        activeCurrent = jid(11);
        activeQueue = makeQ([jid(13)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(11)); // second copy
        await until(() => !jc.queueJumping && !jc.likeLoading && !jc.queueLoading);
        equal(steps, 3, 'duplicate jump: lands on exact third step');

        // d. Retarget forward continues, retarget backward cancels cleanly
        activeCurrent = jid(20);
        activeQueue = makeQ([jid(21), jid(22), jid(23), jid(24)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(20));
        await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 4);
        steps = 0;
        jc.jumpToQueueIndex(1, () => {
            steps++;
            return true;
        });
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(21));
        check(jc.jumpToQueueIndex(3, () => {
            steps++;
            return true;
        }) && jc.queueJumpIndex === 3, 'retarget forward updates target index');
        check(!jc.jumpToQueueIndex(0, () => {
            steps++;
            return true;
        }) && !jc.queueJumping, 'retarget to already-passed row cancels jump');

        // e. Closing queue, closing card, ad track, non-Spotify player, and watchdog timeout cancel
        const runCancelCase = async (label, cancelFn) => {
            activeCurrent = jid(30);
            activeQueue = makeQ([jid(31), jid(32), jid(33)]);
            jc.setTrack(SPOTIFY_PLAYER, mkTrack(30));
            jc.setCardOpen(true);
            jc.setQueueOpen(true);
            await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 3);
            steps = 0;
            jc.jumpToQueueIndex(2, () => {
                steps++;
                return true;
            });
            check(jc.queueJumping, `${label}: jump active`);
            cancelFn(jc);
            await sleep(30);
            check(!jc.queueJumping && jc._jumpPaceId === 0 && jc._jumpTimeoutId === 0,
                `${label}: cancels cleanly with zero timers`);
        };
        await runCancelCase('setQueueOpen(false)', c => c.setQueueOpen(false));
        await runCancelCase('setCardOpen(false)', c => c.setCardOpen(false));
        await runCancelCase('Spotify ad', c =>
            c.setTrack(SPOTIFY_PLAYER, {trackId: `/com/spotify/ad/${jid(99)}`, title: 'Ad'}));
        await runCancelCase('non-Spotify player', c =>
            c.setTrack({busName: 'org.mpris.MediaPlayer2.vlc', desktopEntry: 'vlc'}, mkTrack(40)));
        activeCurrent = jid(30);
        activeQueue = makeQ([jid(31), jid(32), jid(33)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(30));
        jc.setCardOpen(true);
        jc.setQueueOpen(true);
        await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 3);
        jc.jumpToQueueIndex(2, () => true);
        check(jc.queueJumping && jc._jumpTimeoutId !== 0, 'watchdog timeout: jump active with timer');
        await sleep(160);
        check(!jc.queueJumping && jc._jumpPaceId === 0 && jc._jumpTimeoutId === 0,
            'watchdog timeout: cancels cleanly with zero timers');

        // Replaying latest track on cancel when queue closed mid-jump syncs Like without queue fetch
        activeCurrent = jid(50);
        activeQueue = makeQ([jid(51), jid(52), jid(53)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(50));
        jc.setCardOpen(true);
        jc.setQueueOpen(true);
        await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 3);
        requests.length = 0;
        jc.jumpToQueueIndex(2, () => true);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(51));
        jc.setQueueOpen(false);
        await until(() => !jc.likeLoading);
        check(requests.some(r => r.path === '/v1/me/library/contains') &&
            !requests.some(r => r.path === '/v1/me/player/queue'),
        'cancelling by closing queue syncs Like for latest track without refetching queue');

        // Starting a jump cancels any in-flight _fetchQueue() so its late reply cannot
        // overwrite the queue snapshot or shift row indices mid-jump.
        activeCurrent = jid(60);
        activeQueue = makeQ([jid(61), jid(62), jid(63)]);
        jc.setTrack(SPOTIFY_PLAYER, mkTrack(60));
        jc.setCardOpen(true);
        jc.setQueueOpen(true);
        await until(() => !jc.likeLoading && !jc.queueLoading && jc.queue.length === 3);
        let heldQueueMsg = null;
        const jumpHandler = customHandler;
        customHandler = (srv, msg, path, q, rec) => {
            if (path === '/v1/me/player/queue') {
                heldQueueMsg = msg;
                holdMsg(srv, msg);
                return true;
            }
            return jumpHandler(srv, msg, path, q, rec);
        };
        jc.setQueueOpen(false);
        jc.setQueueOpen(true);
        await until(() => heldQueueMsg !== null);
        jc.jumpToQueueIndex(1, () => true);
        heldQueueMsg.set_status(200, null);
        heldQueueMsg.set_response('application/json', Soup.MemoryUse.COPY,
            new TextEncoder().encode(JSON.stringify({
                currently_playing: {id: jid(60), type: 'track'},
                queue: makeQ([jid(91), jid(92)]),
            })));
        releaseMsg(mainServer, heldQueueMsg);
        await sleep(40);
        equal(jc.queue.map(i => i.id), [jid(61), jid(62), jid(63)],
            'in-flight queue reply does not overwrite queue snapshot during jump');
        jc.cancelQueueJump(false);
        customHandler = jumpHandler;

        jc.destroy();
        customHandler = origHandler;
    }

    // Stale reply dropped when track switches mid-request
    containsResp = [true];
    let heldMsg = null;
    const origHandler = customHandler;
    customHandler = (srv, msg, path, q, rec) => {
        if (path === '/v1/me/library/contains' && q.uris?.includes('222222')) {
            heldMsg = msg;
            holdMsg(srv, msg);
            return true;
        }
        return origHandler(srv, msg, path, q, rec);
    };
    client.setQueueOpen(false);
    client.setTrack(SPOTIFY_PLAYER, TRACK2);
    await until(() => heldMsg !== null);
    client.setTrack(SPOTIFY_PLAYER, TRACK1);
    heldMsg.set_status(200, null);
    heldMsg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('[false]'));
    releaseMsg(mainServer, heldMsg);
    await sleep(60);
    check(client.liked === true, 'stale Like check reply for previous track is ignored');

    // Concurrent 401 refresh race + rotation + non-rotation
    customHandler = origHandler;
    let refreshCount = 0;
    let raceTrackId = '';
    let apiTokenNeeded = 'tok_refreshed_1';
    let rotatedToken = 'ref_2';
    requests.length = 0;
    customHandler = (_srv, msg, path, _q, rec) => {
        if (path === '/api/token') {
            refreshCount++;
            const payload = {
                access_token: apiTokenNeeded,
                expires_in: 3600,
                ...(rotatedToken ? {refresh_token: rotatedToken} : {}),
            };
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(JSON.stringify(payload)));
            return true;
        }
        if (rec.auth !== `Bearer ${apiTokenNeeded}`) {
            msg.set_status(401, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode('{"error":{"status":401,"message":"Expired"}}'));
            return true;
        }
        if (path === '/v1/me/library/contains') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('[true]'));
            return true;
        }
        if (path === '/v1/me/player/queue') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(
                JSON.stringify({currently_playing: {id: raceTrackId, type: 'track'}, queue: []})));
            return true;
        }
        return false;
    };

    const TRACK3 = {trackId: '/com/spotify/track/3333333333333333333333', title: 'Race', artist: 'Test'};
    raceTrackId = '3333333333333333333333';
    client.setQueueOpen(true);
    client.setTrack(SPOTIFY_PLAYER, TRACK3);
    await until(() => !client.likeLoading && !client.queueLoading && refreshCount >= 1);
    equal(refreshCount, 1, 'concurrent 401 responses trigger exactly one single-flight refresh');
    check(JSON.parse(secret.getRaw()).refreshToken === 'ref_2', 'refresh token rotation persisted');

    // Non-rotated refresh preserves existing refresh token ('ref_2')
    rotatedToken = '';
    apiTokenNeeded = 'tok_refreshed_2';
    const TRACK4 = {trackId: '/com/spotify/track/4444444444444444444444', title: 'NoRotate', artist: 'Test'};
    raceTrackId = '4444444444444444444444';
    client.setTrack(SPOTIFY_PLAYER, TRACK4);
    await until(() => !client.likeLoading && !client.queueLoading && JSON.parse(secret.getRaw()).accessToken === 'tok_refreshed_2');
    check(JSON.parse(secret.getRaw()).refreshToken === 'ref_2', 'non-rotating refresh preserves existing refresh token');

    // 429 Retry-After + QUOTA_EXCEEDED cooldown (real HTTP 429 status via raw listener)
    limitRequests.length = 0;
    const origApiOrigin = client._apiOrigin;
    client._apiOrigin = limitOrigin;
    const TRACK5 = {trackId: '/com/spotify/track/5555555555555555555555', title: 'Quota', artist: 'Test'};
    client.setQueueOpen(false);
    client.setTrack(SPOTIFY_PLAYER, TRACK5);
    await until(() => !client.likeLoading);
    const hitsAt429 = limitRequests.length;
    check(hitsAt429 === 1 && client._retryAfterUntil > clockNow,
        '429 Retry-After records backoff deadline');
    client.setQueueOpen(true);
    await sleep(40);
    equal(limitRequests.length, hitsAt429, 'Retry-After cooldown prevents extra requests during backoff');
    client._apiOrigin = origApiOrigin;

    // Closing card cancels active requests and performs zero background work
    client.setCardOpen(false);
    const hitsAtClose = requests.length;
    clockNow += 20000;
    client.setTrack(SPOTIFY_PLAYER, TRACK1);
    await sleep(60);
    equal(requests.length, hitsAtClose, 'closed card performs zero network work on track change');

    // Logout during an active in-flight slow request cancels immediately and wipes state
    let inflightMsg = null;
    customHandler = (srv, msg, path) => {
        if (path === '/v1/me/library/contains') {
            inflightMsg = msg;
            holdMsg(srv, msg);
            return true;
        }
        return false;
    };
    const TRACK6 = {trackId: '/com/spotify/track/6666666666666666666666', title: 'LogoutFlight', artist: 'Test'};
    client.setCardOpen(true);
    client.setTrack(SPOTIFY_PLAYER, TRACK6);
    await until(() => inflightMsg !== null);
    settings.set_boolean('spotify-connected', false);
    settings.set_uint64('spotify-auth-rev', 2);
    await auth.logout();
    check(secret.getRaw() === null && !client.available && client.queue.length === 0 && client.liked === null,
        'logout clears secret store and wipes all client state');
    inflightMsg.set_status(200, null);
    inflightMsg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('[true]'));
    releaseMsg(mainServer, inflightMsg);
    await sleep(40);
    check(client.liked === null && !client.available, 'late reply after logout stays ignored');

    // 401 followed by 400 invalid_grant marks session expired, clears secret, does not loop
    requests.length = 0;
    secret.setRaw(JSON.stringify({
        accessToken: 'tok_bad',
        refreshToken: 'ref_revoked',
        expiresAtMs: clockNow + 3600000,
    }));
    settings.set_boolean('spotify-connected', true);
    settings.set_uint64('spotify-auth-rev', 3);
    let tokenHits = 0;
    customHandler = (_srv, msg, path) => {
        if (path === '/api/token') {
            tokenHits++;
            msg.set_status(400, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode('{"error":"invalid_grant","error_description":"Revoked"}'));
            return true;
        }
        if (path === '/v1/me/library/contains') {
            msg.set_status(401, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode('{"error":{"status":401,"message":"Expired"}}'));
            return true;
        }
        return false;
    };
    const TRACK7 = {trackId: '/com/spotify/track/7777777777777777777777', title: 'Revoked', artist: 'Test'};
    client.setTrack(SPOTIFY_PLAYER, TRACK7);
    await until(() => !client.likeLoading && !client.available);
    equal(tokenHits, 1, '400 invalid_grant on refresh stops immediately without retry loop');
    check(secret.getRaw() === null && !client.available && !settings.get_boolean('spotify-connected'),
        'invalid_grant clears secret store, marks session expired, and syncs spotify-connected false');

    // Logout serializes behind an active refresh so rotated tokens are not orphaned in keyring
    secret.setRaw(JSON.stringify({
        accessToken: 'tok_old',
        refreshToken: 'ref_race',
        expiresAtMs: clockNow - 1000,
    }));
    settings.set_boolean('spotify-connected', true);
    settings.set_uint64('spotify-auth-rev', 4);
    let heldRefreshMsg = null;
    customHandler = (srv, msg, path) => {
        if (path === '/api/token') {
            heldRefreshMsg = msg;
            holdMsg(srv, msg);
            return true;
        }
        return false;
    };
    const refreshRace = auth.refresh(CLIENT_ID, {refreshToken: 'ref_race', scope: ''}).catch(e => e);
    await until(() => heldRefreshMsg !== null);
    const logoutPromise = auth.logout();
    heldRefreshMsg.set_status(200, null);
    heldRefreshMsg.set_response('application/json', Soup.MemoryUse.COPY,
        new TextEncoder().encode('{"access_token":"tok_race","refresh_token":"ref_new","expires_in":3600}'));
    releaseMsg(mainServer, heldRefreshMsg);
    await refreshRace;
    await logoutPromise;
    check(secret.getRaw() === null, 'logout during refresh leaves keyring empty');

    client.destroy();
    auth.destroy();
    http.destroy();
}
}

const loop = GLib.MainLoop.new(null, false);
main().catch(e => {
    check(false, `unexpected spotify test error: ${e.message ?? e}`);
}).finally(() => {
    for (const m of [...heldMsgs]) {
        try {
            m.set_status(503, null);
            releaseMsg(mainServer, m);
        } catch (_e) {
            // Already released.
        }
    }
    limitCancel.cancel();
    limitListener.close();
    mainServer.disconnect();
    evilServer.disconnect();
    loop.quit();
});
loop.run();
finish('spotify');
