// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {isAllowedUrl as isAllowedOriginUrl} from './urlLogic.js';

export const SPOTIFY_ACCOUNTS_ORIGIN = 'https://accounts.spotify.com';
export const SPOTIFY_API_ORIGIN = 'https://api.spotify.com';
// Spotify serves album and show art from this host only.
export const SPOTIFY_IMAGE_ORIGIN = 'https://i.scdn.co';
// Queue covers show at 32 px, so 64 px stays sharp at a scale of 2.
export const QUEUE_COVER_PX = 64;
export const SPOTIFY_SCOPES = Object.freeze([
    'user-library-read',
    'user-library-modify',
    'user-read-currently-playing',
    'user-read-playback-state',
]);
export const CALLBACK_PATH = '/callback';
// Spotify's dashboard rejects a loopback Redirect URI without a port, so sign-in
// listens on one fixed port that users register once. It is below Linux's
// ephemeral range (32768-60999), so outgoing connections never take it.
export const CALLBACK_PORT = 29173;
export const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
export const MAX_RESPONSE_BYTES = 256 * 1024;
export const MAX_CALLBACK_REQUEST_BYTES = 8 * 1024;
export const MAX_QUEUE_ITEMS = 12;
export const MAX_LIKE_CACHE = 64;
export const REQUEST_TIMEOUT_MS = 10000;
export const CALLBACK_TIMEOUT_MS = 120000;
export const TOKEN_EXPIRY_SKEW_MS = 60000;
export const MAX_RETRY_AFTER_MS = 300000;
export const DEFAULT_ALLOWED_ORIGINS = Object.freeze([
    SPOTIFY_ACCOUNTS_ORIGIN,
    SPOTIFY_API_ORIGIN,
]);

export const CALLBACK_HTML_OK =
    '<!doctype html><html><head><meta charset="utf-8"><title>Hippocrene</title></head>' +
    '<body><h1>Signed in to Spotify</h1><p>You can close this tab and return to settings.</p></body></html>';
export const CALLBACK_HTML_DENIED =
    '<!doctype html><html><head><meta charset="utf-8"><title>Hippocrene</title></head>' +
    '<body><h1>Spotify sign-in cancelled</h1><p>You can close this tab.</p></body></html>';
export const CALLBACK_HTML_ERROR =
    '<!doctype html><html><head><meta charset="utf-8"><title>Hippocrene</title></head>' +
    '<body><h1>Spotify sign-in failed</h1><p>You can close this tab and try again in settings.</p></body></html>';

const MOD_B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MOD_B64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const _utf8Encoder = new TextEncoder();

export function isValidClientId(id) {
    return typeof id === 'string' && /^[0-9a-fA-F]{32}$/.test(id.trim());
}

export function isSpotifyPlayer(player) {
    if (!player || typeof player !== 'object')
        return false;
    const rawBus = typeof player.busName === 'string' && player.busName
        ? player.busName
        : (typeof player.id === 'string' ? player.id : '');
    const bus = rawBus.trim();
    if (bus === 'org.mpris.MediaPlayer2.spotify' ||
        bus.startsWith('org.mpris.MediaPlayer2.spotify.'))
        return true;
    const entry = typeof player.desktopEntry === 'string'
        ? player.desktopEntry.trim().toLowerCase().replace(/\.desktop$/, '')
        : '';
    return entry === 'spotify' || entry === 'com.spotify.client';
}

export function isSpotifyAd(track) {
    if (!track || typeof track !== 'object')
        return false;
    const rawId = typeof track.trackId === 'string' ? track.trackId.trim() : '';
    return rawId.startsWith('/com/spotify/ad/') || rawId.startsWith('spotify:ad:');
}

export function extractSpotifyItemId(track) {
    if (!track || typeof track !== 'object')
        return '';
    const rawId = typeof track.trackId === 'string' ? track.trackId.trim() : '';
    if (rawId) {
        const m = /^(?:\/com\/spotify\/(?:track|episode)\/|\/org\/mpris\/MediaPlayer2\/Track\/|spotify:(?:track|episode):)([A-Za-z0-9]{22})$/.exec(rawId);
        if (m)
            return m[1];
        if (rawId.startsWith('/com/spotify/') ||
            rawId.startsWith('/org/mpris/MediaPlayer2/') ||
            rawId.startsWith('spotify:'))
            return '';
    }
    const rawUrl = typeof track.url === 'string' ? track.url.trim() : '';
    const urlMatch = /^https:\/\/open\.spotify\.com\/(?:track|episode)\/([A-Za-z0-9]{22})(?:[?#].*)?$/.exec(rawUrl);
    return urlMatch ? urlMatch[1] : '';
}

export function queueJumpTrackKey(track) {
    if (!track || typeof track !== 'object')
        return '';
    const id = extractSpotifyItemId(track);
    if (id)
        return id;
    for (const field of [track.trackId, track.url, track.title]) {
        const v = typeof field === 'string' ? field.trim() : '';
        if (v)
            return v;
    }
    return '';
}

export function planQueueJump(queue, index, currentTrackKey = '') {
    if (!Array.isArray(queue) || !Number.isInteger(index) ||
        index < 0 || index >= Math.min(queue.length, MAX_QUEUE_ITEMS))
        return null;
    const item = queue[index];
    if (!item || typeof item !== 'object')
        return null;
    const targetId = typeof item.id === 'string' ? item.id : '';
    const hasEarlierDuplicate = Boolean(targetId) &&
        queue.slice(0, index).some(q => q?.id === targetId);
    return {
        targetIndex: index,
        targetId,
        stepsTotal: index + 1,
        stepsRemaining: index + 1,
        stepsTaken: 0,
        matchById: Boolean(targetId) && !hasEarlierDuplicate,
        lastTrackKey: typeof currentTrackKey === 'string' ? currentTrackKey : '',
    };
}

export function advanceQueueJump(state, nextTrackKey) {
    if (!state || typeof nextTrackKey !== 'string' || !nextTrackKey ||
        nextTrackKey === state.lastTrackKey)
        return {status: 'wait', state};
    const stepsTaken = state.stepsTaken + 1;
    const stepsRemaining = state.stepsRemaining - 1;
    const nextState = {
        ...state,
        stepsTaken,
        stepsRemaining,
        lastTrackKey: nextTrackKey,
    };
    const landed = stepsRemaining <= 0 ||
        (state.matchById && nextTrackKey === state.targetId);
    return {status: landed ? 'done' : 'step', state: nextState};
}

export function retargetQueueJump(state, queue, newIndex) {
    if (!state || !Array.isArray(queue) || !Number.isInteger(newIndex))
        return {action: 'cancel', state: null};
    if (newIndex === state.targetIndex)
        return {action: 'noop', state};
    if (newIndex < 0 || newIndex >= Math.min(queue.length, MAX_QUEUE_ITEMS))
        return {action: 'cancel', state: null};
    const wantedSteps = newIndex + 1;
    const remaining = wantedSteps - state.stepsTaken;
    if (remaining <= 0)
        return {action: 'cancel', state: null};
    const item = queue[newIndex];
    if (!item || typeof item !== 'object')
        return {action: 'cancel', state: null};
    const targetId = typeof item.id === 'string' ? item.id : '';
    const hasEarlierDuplicate = Boolean(targetId) &&
        queue.slice(state.stepsTaken, newIndex).some(q => q?.id === targetId);
    return {
        action: 'continue',
        state: {
            ...state,
            targetIndex: newIndex,
            targetId,
            stepsTotal: wantedSteps,
            stepsRemaining: remaining,
            matchById: Boolean(targetId) && !hasEarlierDuplicate,
        },
    };
}

export function extractSpotifyTrack(track) {
    if (!track || typeof track !== 'object')
        return null;
    const rawId = typeof track.trackId === 'string' ? track.trackId.trim() : '';
    if (rawId) {
        const m = /^(?:\/com\/spotify\/track\/|\/org\/mpris\/MediaPlayer2\/Track\/|spotify:track:)([A-Za-z0-9]{22})$/.exec(rawId);
        if (m)
            return {id: m[1], uri: `spotify:track:${m[1]}`};
        // Reject adverts, podcasts/episodes, local tracks, and malformed Spotify URIs.
        if (rawId.startsWith('/com/spotify/') ||
            rawId.startsWith('/org/mpris/MediaPlayer2/') ||
            rawId.startsWith('spotify:'))
            return null;
    }
    const rawUrl = typeof track.url === 'string' ? track.url.trim() : '';
    const urlMatch = /^https:\/\/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[?#].*)?$/.exec(rawUrl);
    if (!urlMatch)
        return null;
    return {id: urlMatch[1], uri: `spotify:track:${urlMatch[1]}`};
}

export function base64UrlEncode(bytes) {
    if (!bytes || typeof bytes.length !== 'number')
        return '';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i] & 0xff;
        const has1 = i + 1 < bytes.length;
        const has2 = i + 2 < bytes.length;
        const b1 = has1 ? (bytes[i + 1] & 0xff) : 0;
        const b2 = has2 ? (bytes[i + 2] & 0xff) : 0;
        const n = (b0 << 16) | (b1 << 8) | b2;
        out += MOD_B64URL_CHARS[(n >>> 18) & 63];
        out += MOD_B64URL_CHARS[(n >>> 12) & 63];
        if (has1)
            out += MOD_B64URL_CHARS[(n >>> 6) & 63];
        if (has2)
            out += MOD_B64URL_CHARS[n & 63];
    }
    return out;
}

export function generateVerifier(randomBytes) {
    if (!randomBytes || randomBytes.length < 32)
        throw new Error('PKCE verifier requires at least 32 random bytes');
    return base64UrlEncode(randomBytes);
}

export function generateState(randomBytes) {
    if (!randomBytes || randomBytes.length < 16)
        throw new Error('OAuth state requires at least 16 random bytes');
    return base64UrlEncode(randomBytes);
}

export function pkceChallenge(_verifier, sha256Bytes) {
    if (!sha256Bytes || sha256Bytes.length !== 32)
        throw new Error('PKCE S256 challenge expects a 32-byte SHA-256 digest');
    return base64UrlEncode(sha256Bytes);
}

export function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string')
        return false;
    const ba = _utf8Encoder.encode(a);
    const bb = _utf8Encoder.encode(b);
    let diff = ba.length ^ bb.length;
    const maxLen = Math.max(ba.length, bb.length);
    for (let i = 0; i < maxLen; i++) {
        const va = i < ba.length ? ba[i] : 0;
        const vb = i < bb.length ? bb[i] : 0;
        diff |= va ^ vb;
    }
    return diff === 0;
}

export function isAllowedUrl(url, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
    return isAllowedOriginUrl(url, allowedOrigins);
}

export function isLoopbackRedirectUri(uri) {
    return typeof uri === 'string' &&
        /^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/.test(uri);
}

export function buildAuthorizeUrl({
    accountsOrigin = SPOTIFY_ACCOUNTS_ORIGIN,
    clientId,
    redirectUri,
    state,
    challenge,
    scopes = SPOTIFY_SCOPES,
    allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
} = {}) {
    if (!isValidClientId(clientId))
        throw new Error('Invalid Spotify client ID');
    if (!isLoopbackRedirectUri(redirectUri))
        throw new Error('Redirect URI must be http://127.0.0.1:<port>/callback');
    if (typeof state !== 'string' || state.length < 16)
        throw new Error('Missing PKCE state');
    if (typeof challenge !== 'string' || challenge.length < 32)
        throw new Error('Missing PKCE challenge');
    const cleanOrigin = String(accountsOrigin).replace(/\/+$/, '');
    const base = `${cleanOrigin}/authorize`;
    if (!isAllowedUrl(base, allowedOrigins))
        throw new Error('Accounts origin not allowed');
    const params = [
        ['response_type', 'code'],
        ['client_id', clientId.trim()],
        ['scope', (Array.isArray(scopes) ? scopes : SPOTIFY_SCOPES).join(' ')],
        ['redirect_uri', redirectUri],
        ['state', state],
        ['code_challenge_method', 'S256'],
        ['code_challenge', challenge],
    ].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    return `${base}?${params}`;
}

function _decodeParam(s) {
    return decodeURIComponent(s.replace(/\+/g, ' '));
}

function _parseLoopbackHost(rawText, expectedPort) {
    const headerBlock = rawText.split(/\r?\n\r?\n/, 1)[0];
    const headerLines = headerBlock.split(/\r?\n/).slice(1);
    const hosts = [];
    for (const hline of headerLines) {
        const colon = hline.indexOf(':');
        if (colon <= 0)
            continue;
        if (hline.slice(0, colon).trim().toLowerCase() === 'host')
            hosts.push(hline.slice(colon + 1).trim());
    }
    if (hosts.length > 1)
        return false;
    if (hosts.length === 0)
        return expectedPort === null;
    const match = /^127\.0\.0\.1(?::(\d{1,5}))?$/.exec(hosts[0]);
    if (!match)
        return false;
    if (!match[1])
        return true;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        return false;
    return expectedPort === null || port === expectedPort;
}

export function parseCallbackRequest(rawText, expectedPath = CALLBACK_PATH, expectedState = '',
    expectedPort = null) {
    if (typeof rawText !== 'string' || !rawText)
        return {kind: 'error', reason: 'empty-request'};
    const firstLineEnd = rawText.indexOf('\n');
    const line = (firstLineEnd >= 0 ? rawText.slice(0, firstLineEnd) : rawText).replace(/\r$/, '');
    const parts = line.split(' ');
    if (parts.length !== 3 || !/^HTTP\/1\.[01]$/.test(parts[2]))
        return {kind: 'error', reason: 'malformed-request'};
    if (!_parseLoopbackHost(rawText, expectedPort))
        return {kind: 'bad-host'};
    if (parts[0] !== 'GET')
        return {kind: 'method-not-allowed'};
    const target = parts[1];
    const qIdx = target.indexOf('?');
    const path = qIdx >= 0 ? target.slice(0, qIdx) : target;
    const query = qIdx >= 0 ? target.slice(qIdx + 1) : '';
    if (path === '/favicon.ico')
        return {kind: 'ignore'};
    if (path !== expectedPath)
        return {kind: 'wrong-path', path};

    const params = Object.create(null);
    if (query) {
        for (const pair of query.split('&')) {
            if (!pair)
                continue;
            const eq = pair.indexOf('=');
            try {
                const key = _decodeParam(eq >= 0 ? pair.slice(0, eq) : pair);
                const val = _decodeParam(eq >= 0 ? pair.slice(eq + 1) : '');
                if (!(key in params))
                    params[key] = val;
            } catch (_e) {
                return {kind: 'error', reason: 'malformed-query'};
            }
        }
    }

    if (typeof expectedState !== 'string' || !expectedState ||
        typeof params.state !== 'string' || !timingSafeEqual(params.state, expectedState))
        return {kind: 'bad-state'};
    if (typeof params.error === 'string' && params.error.length > 0)
        return params.error === 'access_denied' ? {kind: 'denied'} : {kind: 'error', reason: 'oauth-error'};
    if (typeof params.code !== 'string' || params.code.length === 0)
        return {kind: 'error', reason: 'missing-code'};
    return {kind: 'ok', code: params.code};
}

export function formatHttpResponse(statusLine, bodyHtml) {
    const body = typeof bodyHtml === 'string' ? bodyHtml : '';
    const byteLen = _utf8Encoder.encode(body).length;
    return [
        `HTTP/1.1 ${statusLine}`,
        'Content-Type: text/html; charset=utf-8',
        `Content-Length: ${byteLen}`,
        'Cache-Control: no-store',
        "Content-Security-Policy: default-src 'none'",
        'X-Content-Type-Options: nosniff',
        'Connection: close',
        '',
        body,
    ].join('\r\n');
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
    if (headerValue === null || headerValue === undefined)
        return 0;
    const s = String(headerValue).trim();
    if (!s)
        return 0;
    if (/^\d+$/.test(s))
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Number(s) * 1000));
    const parsedDate = Date.parse(s);
    if (!Number.isFinite(parsedDate))
        return 0;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedDate - nowMs));
}

function _clip(value, maxLen = 200) {
    if (typeof value !== 'string')
        return '';
    const trimmed = value.trim();
    if (trimmed.length <= maxLen)
        return trimmed;
    let out = '';
    let n = 0;
    for (const ch of trimmed) {
        if (n >= maxLen)
            break;
        out += ch;
        n++;
    }
    return out;
}

export function parseSpotifyError(status, bodyText) {
    let parsed = null;
    if (typeof bodyText === 'string' && bodyText.trim()) {
        try {
            parsed = JSON.parse(bodyText);
        } catch (_e) {
            parsed = null;
        }
    }
    const errObj = parsed && typeof parsed === 'object'
        ? (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed)
        : null;
    const reason = typeof errObj?.reason === 'string' ? errObj.reason : '';
    const codeStr = typeof parsed?.error === 'string' ? parsed.error : '';
    const message = _clip(typeof errObj?.message === 'string'
        ? errObj.message
        : (typeof parsed?.error_description === 'string' ? parsed.error_description : ''), 160);
    if (status === 429) {
        return {
            code: reason === 'QUOTA_EXCEEDED' ? 'quota-exceeded' : 'rate-limited',
            status,
            reason,
            message: message || 'Spotify rate limit reached.',
        };
    }
    if (status === 401)
        return {code: 'unauthorized', status, reason, message: message || 'Spotify session expired.'};
    if (status === 403)
        return {code: 'forbidden', status, reason, message: message || 'Spotify access denied.'};
    if (status >= 500)
        return {code: 'server-error', status, reason, message: message || 'Spotify server error.'};
    return {
        code: codeStr === 'invalid_grant' ? 'invalid-grant' : 'api-error',
        status,
        reason,
        message: message || `Spotify request failed (${status}).`,
    };
}

/**
 * The URL of the smallest image at least `want` pixels wide, else the largest,
 * from a Spotify `images` array. Only URLs on an allowed origin count, by
 * default Spotify's HTTPS image host.
 */
export function pickImageUrl(images, want = QUEUE_COVER_PX,
    allowedOrigins = [SPOTIFY_IMAGE_ORIGIN]) {
    if (!Array.isArray(images))
        return '';
    let best = null;
    for (const image of images) {
        const url = typeof image?.url === 'string' ? image.url : '';
        if (!url || url.length > 512 || !isAllowedUrl(url, allowedOrigins))
            continue;
        const width = Number.isFinite(image.width) && image.width > 0 ? image.width : 0;
        const fits = width >= want;
        if (!best ||
            (fits && (!best.fits || width < best.width)) ||
            (!fits && !best.fits && width > best.width))
            best = {url, width, fits};
    }
    return best?.url ?? '';
}

/**
 * The id of the track a queue response says is playing, or '' when Spotify
 * reports nothing playing or something that is not a track.
 */
export function queueCurrentId(data) {
    const item = data?.currently_playing;
    if (!item || typeof item !== 'object' || item.type !== 'track')
        return '';
    return typeof item.id === 'string' && /^[A-Za-z0-9]{22}$/.test(item.id) ? item.id : '';
}

export function parseQueueResponse(data, maxItems = MAX_QUEUE_ITEMS,
    imageOrigins = [SPOTIFY_IMAGE_ORIGIN]) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.queue))
        return [];
    const limit = Number.isInteger(maxItems) && maxItems > 0 ? Math.min(maxItems, 50) : MAX_QUEUE_ITEMS;
    const out = [];
    for (const item of data.queue) {
        if (out.length >= limit)
            break;
        if (!item || typeof item !== 'object')
            continue;
        const title = _clip(item.name, 200);
        const uri = _clip(item.uri, 120);
        const id = _clip(item.id, 64);
        if (!title || !uri)
            continue;
        const kind = item.type === 'episode' ? 'episode' : 'track';
        let subtitle = '';
        if (kind === 'track' && Array.isArray(item.artists)) {
            subtitle = _clip(item.artists
                .map(a => (a && typeof a.name === 'string' ? a.name.trim() : ''))
                .filter(Boolean)
                .join(', '), 200);
        } else if (kind === 'episode' && item.show && typeof item.show.name === 'string') {
            subtitle = _clip(item.show.name, 200);
        }
        const images = kind === 'track' ? item.album?.images : (item.images ?? item.show?.images);
        const image = pickImageUrl(images, QUEUE_COVER_PX, imageOrigins);
        out.push({id, uri, kind, title, subtitle, image});
    }
    return out;
}

export function serializeTokenBundle(bundle) {
    if (!bundle || typeof bundle !== 'object' ||
        typeof bundle.accessToken !== 'string' || !bundle.accessToken)
        throw new Error('Cannot serialize invalid token bundle');
    return JSON.stringify({
        accessToken: bundle.accessToken,
        refreshToken: typeof bundle.refreshToken === 'string' ? bundle.refreshToken : '',
        expiresAtMs: Number.isFinite(bundle.expiresAtMs) ? bundle.expiresAtMs : 0,
        scope: typeof bundle.scope === 'string' ? bundle.scope : '',
        tokenType: typeof bundle.tokenType === 'string' ? bundle.tokenType : 'Bearer',
    });
}

export function parseTokenBundle(text) {
    if (typeof text !== 'string' || !text.trim())
        return null;
    try {
        const obj = JSON.parse(text);
        if (!obj || typeof obj !== 'object' ||
            typeof obj.accessToken !== 'string' || !obj.accessToken)
            return null;
        return {
            accessToken: obj.accessToken,
            refreshToken: typeof obj.refreshToken === 'string' ? obj.refreshToken : '',
            expiresAtMs: Number.isFinite(obj.expiresAtMs) ? obj.expiresAtMs : 0,
            scope: typeof obj.scope === 'string' ? obj.scope : '',
            tokenType: typeof obj.tokenType === 'string' ? obj.tokenType : 'Bearer',
        };
    } catch (_e) {
        return null;
    }
}

export function isTokenFresh(bundle, nowMs = Date.now()) {
    return Boolean(
        bundle &&
        typeof bundle.accessToken === 'string' &&
        bundle.accessToken.length > 0 &&
        Number.isFinite(bundle.expiresAtMs) &&
        (bundle.expiresAtMs - nowMs) > TOKEN_EXPIRY_SKEW_MS
    );
}

// Unused helper constant reference guard kept internal cleanly.
void MOD_B64_CHARS;
