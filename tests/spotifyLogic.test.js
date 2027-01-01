// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {
    CALLBACK_PORT, MAX_QUEUE_ITEMS, REDIRECT_URI, SPOTIFY_SCOPES, advanceQueueJump, base64UrlEncode,
    buildAuthorizeUrl, extractSpotifyItemId, extractSpotifyTrack, formatHttpResponse, generateState,
    generateVerifier, isAllowedUrl, isLoopbackRedirectUri, isSpotifyAd, isSpotifyPlayer,
    isTokenFresh, isValidClientId, parseCallbackRequest, parseQueueResponse, parseRetryAfterMs,
    parseSpotifyError, parseTokenBundle, pickImageUrl, pkceChallenge, planQueueJump,
    queueCurrentId, queueJumpTrackKey, retargetQueueJump, serializeTokenBundle, timingSafeEqual,
} from '../extension/lib/spotifyLogic.js';
import {check, equal, finish} from './support/check.js';

const CLIENT_ID = '0123456789abcdef0123456789abcdef';

// Client ID validation
check(isValidClientId(CLIENT_ID), 'accepts 32-hex lowercase client ID');
check(isValidClientId(`  ${CLIENT_ID.toUpperCase()} `), 'trims uppercase 32-hex client ID');
check(!isValidClientId(''), 'rejects empty client ID');
check(!isValidClientId('012345'), 'rejects short client ID');
check(!isValidClientId(`${CLIENT_ID}0`), 'rejects oversized client ID');
check(!isValidClientId('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'), 'rejects non-hex client ID');

// Spotify player matching
check(isSpotifyPlayer({busName: 'org.mpris.MediaPlayer2.spotify'}), 'matches spotify busName');
check(isSpotifyPlayer({id: 'org.mpris.MediaPlayer2.spotify'}), 'matches spotify id');
check(isSpotifyPlayer({busName: 'org.mpris.MediaPlayer2.spotify.instance123'}), 'matches instance busName');
check(isSpotifyPlayer({busName: 'org.mpris.MediaPlayer2.chromium', desktopEntry: 'com.spotify.Client.desktop'}),
    'matches flatpak desktopEntry case-insensitively');
check(!isSpotifyPlayer({busName: 'org.mpris.MediaPlayer2.vlc', desktopEntry: 'vlc'}), 'rejects vlc');
check(!isSpotifyPlayer({id: 'org.mpris.MediaPlayer2.vlc'}), 'rejects vlc id');
check(!isSpotifyPlayer({busName: 'org.mpris.MediaPlayer2.firefox', desktopEntry: 'firefox'}), 'rejects browser');
check(!isSpotifyPlayer(null), 'rejects null player');

// Track extraction (tracks only; rejects ads, episodes, local files, malformed IDs)
equal(extractSpotifyTrack({trackId: '/com/spotify/track/4uLU6hMCjMI75M1A2tKUQC'}),
    {id: '4uLU6hMCjMI75M1A2tKUQC', uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC'},
    'parses /com/spotify/track ID');
equal(extractSpotifyTrack({trackId: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC'}),
    {id: '4uLU6hMCjMI75M1A2tKUQC', uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC'},
    'parses spotify:track URI');
equal(extractSpotifyTrack({trackId: '/org/mpris/MediaPlayer2/Track/4uLU6hMCjMI75M1A2tKUQC'}),
    {id: '4uLU6hMCjMI75M1A2tKUQC', uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC'},
    'parses MPRIS Track path');
equal(extractSpotifyTrack({trackId: '', url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc'}),
    {id: '4uLU6hMCjMI75M1A2tKUQC', uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC'},
    'falls back to open.spotify.com track URL when trackId absent');
equal(extractSpotifyTrack({trackId: '/com/spotify/ad/4uLU6hMCjMI75M1A2tKUQC', url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'}),
    null, 'never falls back to URL when trackId marks an advert');
equal(extractSpotifyTrack({trackId: 'spotify:episode:4uLU6hMCjMI75M1A2tKUQC'}), null, 'rejects podcast episode');
equal(extractSpotifyTrack({trackId: '/com/spotify/local/artist/title/123'}), null, 'rejects local track');
equal(extractSpotifyTrack({trackId: '/com/spotify/track/too_short'}), null, 'rejects non-22-char track ID');

// Base64URL and PKCE helpers (RFC 7636 Appendix B test vector bytes)
equal(base64UrlEncode(new Uint8Array([3, 236, 255, 224, 193])), 'A-z_4ME', 'encodes URL-safe without padding');
check(generateVerifier(new Uint8Array(48)).length === 64, 'verifier length matches 48 random bytes');
check(generateState(new Uint8Array(24)).length === 32, 'state length matches 24 random bytes');
equal(pkceChallenge('v', new Uint8Array(32).fill(0)), 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'computes challenge from 32-byte digest');

// Timing-safe state comparison
check(timingSafeEqual('secret-state-1', 'secret-state-1'), 'equal strings match');
check(!timingSafeEqual('secret-state-1', 'secret-state-2'), 'different strings fail');
check(!timingSafeEqual('short', 'longer-string'), 'different lengths fail');

// Origin allowlist & loopback checks
check(isAllowedUrl('https://api.spotify.com/v1/me/library'), 'allows official API HTTPS');
check(isAllowedUrl('https://accounts.spotify.com:443/api/token'), 'normalizes default 443 port');
check(!isAllowedUrl('http://api.spotify.com/v1/me/library'), 'blocks plain HTTP for official hosts');
check(!isAllowedUrl('https://api.spotify.com.evil.example/v1/me'), 'blocks lookalike suffix domain');
check(!isAllowedUrl('https://user@api.spotify.com/v1/me'), 'blocks userinfo injection');
check(isLoopbackRedirectUri('http://127.0.0.1:41234/callback'), 'allows IPv4 loopback URI with port');
check(!isLoopbackRedirectUri('http://localhost:41234/callback'), 'rejects disallowed localhost redirect');
check(!isLoopbackRedirectUri('http://127.0.0.1:41234/other'), 'rejects wrong loopback path');
// Spotify's dashboard refuses a loopback address without a port.
check(!isLoopbackRedirectUri('http://127.0.0.1/callback'), 'rejects a loopback URI without a port');
equal(REDIRECT_URI, 'http://127.0.0.1:29173/callback', 'the registered Redirect URI is fixed');
check(CALLBACK_PORT < 32768 && isLoopbackRedirectUri(REDIRECT_URI),
    'the fixed port is valid and below the ephemeral range');
equal([...SPOTIFY_SCOPES].sort(), ['user-library-modify', 'user-library-read',
    'user-read-currently-playing', 'user-read-playback-state'],
'scopes cover Like and the queue, nothing more');

// Authorize URL builder
{
    const authUrl = buildAuthorizeUrl({
        clientId: CLIENT_ID,
        redirectUri: 'http://127.0.0.1:41234/callback',
        state: 'state_token_123456',
        challenge: 'a'.repeat(43),
    });
    check(authUrl.startsWith('https://accounts.spotify.com/authorize?'), 'targets official accounts host');
    check(authUrl.includes(encodeURIComponent(SPOTIFY_SCOPES.join(' '))), 'requests exact minimal scopes');
    check(authUrl.includes('code_challenge_method=S256'), 'uses S256 PKCE');
    let badAuth = false;
    try {
        buildAuthorizeUrl({
            clientId: CLIENT_ID,
            redirectUri: 'http://localhost:8080/callback',
            state: 'state_token_123456',
            challenge: 'a'.repeat(43),
        });
    } catch (_e) {
        badAuth = true;
    }
    check(badAuth, 'refuses to build authorize URL with localhost');
}

// Callback parsing and static response safety
equal(parseCallbackRequest('GET /callback?code=abc123&state=goodstate0123456 HTTP/1.1\r\n\r\n', '/callback', 'goodstate0123456'),
    {kind: 'ok', code: 'abc123'}, 'accepts valid GET callback with matching state');
equal(parseCallbackRequest('GET /favicon.ico HTTP/1.1\r\n\r\n', '/callback', 'goodstate0123456'),
    {kind: 'ignore'}, 'ignores favicon requests');
equal(parseCallbackRequest('GET /wrong?code=abc HTTP/1.1\r\n\r\n', '/callback', 'goodstate0123456').kind,
    'wrong-path', 'flags unexpected callback path');
equal(parseCallbackRequest('GET /callback?code=abc&state=wrongstate012345 HTTP/1.1\r\n\r\n', '/callback', 'goodstate0123456'),
    {kind: 'bad-state'}, 'rejects bad state');
equal(parseCallbackRequest('GET /callback?error=access_denied&state=goodstate0123456 HTTP/1.1\r\n\r\n', '/callback', 'goodstate0123456'),
    {kind: 'denied'}, 'recognizes user denial');
equal(parseCallbackRequest('POST /callback?code=abc&state=goodstate0123456 HTTP/1.1\r\n\r\n', '/callback', 'goodstate0123456').kind,
    'method-not-allowed', 'flags non-GET callback cleanly');
equal(parseCallbackRequest('GET /callback?code=abc&state=goodstate0123456\r\n\r\n', '/callback', 'goodstate0123456').kind,
    'error', 'rejects missing HTTP version');
equal(parseCallbackRequest('GET /callback?code=abc&state=goodstate0123456 HTTP/1.1\r\nHost: evil.example\r\n\r\n',
    '/callback', 'goodstate0123456', 41234).kind,
'bad-host', 'rejects foreign Host header');
equal(parseCallbackRequest('GET /callback?code=abc&state=goodstate0123456 HTTP/1.1\r\n\r\n',
    '/callback', 'goodstate0123456', 41234).kind,
'bad-host', 'requires Host header when loopback port is enforced');

{
    const httpResp = formatHttpResponse('200 OK', '<html><script-not-present/></html>');
    check(httpResp.includes("Content-Security-Policy: default-src 'none'"), 'callback HTML includes strict CSP');
    check(httpResp.includes('Cache-Control: no-store'), 'callback HTML disables caching');
}

// Retry-After, error parsing, queue parsing, token bundle serialization
equal(parseRetryAfterMs('12'), 12000, 'parses numeric Retry-After seconds');
equal(parseRetryAfterMs('9999'), 300000, 'clamps excessive Retry-After');
equal(parseRetryAfterMs('invalid'), 0, 'invalid Retry-After returns 0');
equal(parseSpotifyError(429, JSON.stringify({error: {status: 429, reason: 'QUOTA_EXCEEDED', message: 'Too fast'}})).code,
    'quota-exceeded', 'detects QUOTA_EXCEEDED in 429 response');
equal(parseSpotifyError(502, 'not json').code, 'server-error', 'handles non-JSON 5xx cleanly');

{
    const hugeQueue = Array.from({length: 25}, (_, i) => ({
        id: `id${i}`,
        uri: `spotify:track:id${i}`,
        type: 'track',
        name: `Song ${i}`,
        artists: [{name: 'Artist A'}, {name: 'Artist B'}],
    }));
    const parsed = parseQueueResponse({
        queue: [null, {name: ''}, ...hugeQueue],
    }, MAX_QUEUE_ITEMS);
    equal(parsed.length, MAX_QUEUE_ITEMS, `caps queue at ${MAX_QUEUE_ITEMS} items`);
    equal(parsed[0], {
        id: 'id0',
        uri: 'spotify:track:id0',
        kind: 'track',
        title: 'Song 0',
        subtitle: 'Artist A, Artist B',
        image: '',
    }, 'formats track queue item cleanly');
    const ep = parseQueueResponse({
        queue: [{id: 'ep1', uri: 'spotify:episode:ep1', type: 'episode', name: 'Ep 1', show: {name: 'Show'}}],
    });
    equal(ep[0], {id: 'ep1', uri: 'spotify:episode:ep1', kind: 'episode', title: 'Ep 1', subtitle: 'Show', image: ''},
        'formats episode queue item cleanly');
}

// Queue covers: the smallest image that is still sharp, from Spotify's image host only.
{
    const img = (width, id = width) => ({url: `https://i.scdn.co/image/${id}`, width, height: width});
    equal(pickImageUrl([img(640), img(300), img(64)]), 'https://i.scdn.co/image/64',
        'picks the 64 px cover from the usual three sizes');
    equal(pickImageUrl([img(640), img(300)]), 'https://i.scdn.co/image/300',
        'picks the smallest cover that is still at least 64 px');
    equal(pickImageUrl([img(32), img(48)]), 'https://i.scdn.co/image/48',
        'falls back to the largest cover when all are small');
    equal(pickImageUrl([{url: 'https://i.scdn.co/image/x'}]), 'https://i.scdn.co/image/x',
        'accepts a cover without a stated width');
    equal(pickImageUrl([{url: 'http://i.scdn.co/image/a', width: 64},
        {url: 'https://evil.example/a', width: 64},
        {url: 'https://i.scdn.co.evil.example/a', width: 64},
        {url: 'file:///etc/passwd', width: 64},
        {url: `https://i.scdn.co/${'a'.repeat(600)}`, width: 64}]), '',
    'refuses plain HTTP, other hosts, files and overlong URLs');
    equal(pickImageUrl(null), '', 'handles a missing images array');
    equal(pickImageUrl([img(64)], 64, ['http://127.0.0.1:8080']), '',
        'only the given origins are allowed');

    const [track, episode, show] = parseQueueResponse({queue: [
        {id: 't', uri: 'spotify:track:t', type: 'track', name: 'T', album: {images: [img(640), img(64)]}},
        {id: 'e', uri: 'spotify:episode:e', type: 'episode', name: 'E', images: [img(300)]},
        {id: 's', uri: 'spotify:episode:s', type: 'episode', name: 'S', show: {name: 'Show', images: [img(64, 'show')]}},
    ]});
    equal([track.image, episode.image, show.image], ['https://i.scdn.co/image/64',
        'https://i.scdn.co/image/300', 'https://i.scdn.co/image/show'],
    'tracks use album art and episodes their own or their show art');
}

{
    const raw = serializeTokenBundle({
        accessToken: 'tok_a',
        refreshToken: 'ref_a',
        expiresAtMs: 500000,
        scope: 'user-library-read',
    });
    const parsed = parseTokenBundle(raw);
    equal(parsed.accessToken, 'tok_a', 'roundtrips token bundle');
    check(isTokenFresh(parsed, 100000), 'fresh before 60s expiry skew');
    check(!isTokenFresh(parsed, 460000), 'stale inside 60s expiry skew');
    equal(parseTokenBundle('{broken'), null, 'rejects broken JSON token bundle');
}

// queueCurrentId: the track a queue response says is playing
{
    const QID = '1111111111111111111111';
    equal(queueCurrentId({currently_playing: {id: QID, type: 'track'}, queue: []}), QID,
        'queueCurrentId reads the playing track id');
    equal(queueCurrentId({currently_playing: null, queue: []}), '', 'queueCurrentId: nothing playing is empty');
    equal(queueCurrentId({queue: []}), '', 'queueCurrentId: missing currently_playing is empty');
    equal(queueCurrentId({currently_playing: {id: QID, type: 'episode'}}), '', 'queueCurrentId: episode is empty');
    equal(queueCurrentId({currently_playing: {id: 'short', type: 'track'}}), '', 'queueCurrentId: short id is empty');
    equal(queueCurrentId({currently_playing: {id: `${QID}x`, type: 'track'}}), '', 'queueCurrentId: long id is empty');
    equal(queueCurrentId({currently_playing: {id: '11111111111111111111-!', type: 'track'}}), '',
        'queueCurrentId: malformed id is empty');
    equal(queueCurrentId({currently_playing: {id: 7, type: 'track'}}), '', 'queueCurrentId: non-string id is empty');
    equal(queueCurrentId({currently_playing: 'x'}), '', 'queueCurrentId: non-object item is empty');
    equal(queueCurrentId(null), '', 'queueCurrentId: null data is empty');
    equal(queueCurrentId('x'), '', 'queueCurrentId: non-object data is empty');
}

// Queue jump helpers (pure planning, stepping, duplicate safety, retargeting)
{
    const id = n => `t${String(n).padStart(21, '0')}`;
    check(isSpotifyAd({trackId: `/com/spotify/ad/${id(1)}`}), 'isSpotifyAd matches /com/spotify/ad/');
    check(isSpotifyAd({trackId: `spotify:ad:${id(1)}`}), 'isSpotifyAd matches spotify:ad:');
    check(!isSpotifyAd({trackId: `/com/spotify/track/${id(1)}`}), 'isSpotifyAd ignores track');

    equal(extractSpotifyItemId({trackId: `/com/spotify/track/${id(1)}`}), id(1), 'extracts track id');
    equal(extractSpotifyItemId({trackId: `/com/spotify/episode/${id(2)}`}), id(2), 'extracts episode id');
    equal(extractSpotifyItemId({trackId: `spotify:episode:${id(3)}`}), id(3), 'extracts spotify:episode URI');
    equal(extractSpotifyItemId({trackId: '', url: `https://open.spotify.com/episode/${id(4)}?si=x`}),
        id(4), 'falls back to open.spotify.com episode URL');
    equal(extractSpotifyItemId({trackId: `/com/spotify/ad/${id(5)}`, url: `https://open.spotify.com/track/${id(5)}`}),
        '', 'does not fall back on ad trackId');
    equal(extractSpotifyItemId({trackId: '/com/spotify/local/file'}), '', 'ignores local track');

    equal(queueJumpTrackKey({trackId: `/com/spotify/track/${id(1)}`, title: 'A'}), id(1), 'key prefers item id');
    equal(queueJumpTrackKey({trackId: '/com/spotify/local/song', title: 'Local'}), '/com/spotify/local/song',
        'key falls back to trackId for local files');
    equal(queueJumpTrackKey({title: 'Only Title'}), 'Only Title', 'key falls back to title');

    const queue = [
        {id: id(1)},
        {id: id(2)},
        {id: id(1)}, // duplicate of index 0
        {id: id(3)},
    ];
    equal(planQueueJump(queue, -1, id(0)), null, 'planQueueJump rejects negative index');
    equal(planQueueJump(queue, 4, id(0)), null, 'planQueueJump rejects out-of-bounds index');
    equal(planQueueJump(queue, 1.5, id(0)), null, 'planQueueJump rejects non-integer index');
    equal(planQueueJump(null, 0, id(0)), null, 'planQueueJump rejects non-array queue');

    const uniquePlan = planQueueJump(queue, 1, id(0));
    equal([uniquePlan.stepsTotal, uniquePlan.stepsRemaining, uniquePlan.matchById], [2, 2, true],
        'unique target enables early ID match');
    const dupPlan = planQueueJump(queue, 2, id(0));
    equal([dupPlan.stepsTotal, dupPlan.stepsRemaining, dupPlan.matchById], [3, 3, false],
        'duplicate target disables early ID match');

    // advanceQueueJump
    let res = advanceQueueJump(uniquePlan, id(0));
    equal(res.status, 'wait', 'same track key waits');
    res = advanceQueueJump(uniquePlan, '');
    equal(res.status, 'wait', 'empty track key waits');
    res = advanceQueueJump(uniquePlan, id(1));
    equal([res.status, res.state.stepsTaken, res.state.stepsRemaining], ['step', 1, 1],
        'intermediate track advances and keeps stepping');
    res = advanceQueueJump(res.state, id(2));
    equal([res.status, res.state.stepsTaken, res.state.stepsRemaining], ['done', 2, 0],
        'reaching target completes jump');
    const early = advanceQueueJump(uniquePlan, id(2));
    equal(early.status, 'done', 'unique target finishes early when ID appears sooner');
    const dupStep = advanceQueueJump(dupPlan, id(1));
    equal(dupStep.status, 'step', 'duplicate target does not stop on earlier copy');
    const dupStep2 = advanceQueueJump(dupStep.state, id(2));
    equal(dupStep2.status, 'step', 'duplicate target keeps stepping on middle track');
    const dupDone = advanceQueueJump(dupStep2.state, id(1));
    equal(dupDone.status, 'done', 'duplicate target finishes on exact step count');

    // retargetQueueJump
    equal(retargetQueueJump(dupStep.state, queue, 2).action, 'noop', 'retarget to same index is noop');
    const fwd = retargetQueueJump(dupStep.state, queue, 3);
    equal([fwd.action, fwd.state.targetIndex, fwd.state.stepsRemaining, fwd.state.matchById],
        ['continue', 3, 3, true], 'retarget forward updates target and remaining steps');
    equal(retargetQueueJump(dupStep.state, queue, 0).action, 'cancel', 'retarget to passed index cancels');
    equal(retargetQueueJump(dupStep.state, queue, 9).action, 'cancel', 'retarget out-of-bounds cancels');
    const dupRetarget = retargetQueueJump(dupStep.state, queue, 2);
    equal(dupRetarget.action, 'noop', 'same targetIndex stays noop');
    const dupLaterQueue = [{id: id(9)}, {id: id(1)}, {id: id(2)}, {id: id(1)}];
    const dupLater = retargetQueueJump(dupStep.state, dupLaterQueue, 3);
    equal([dupLater.action, dupLater.state.matchById], ['continue', false],
        'retarget detects duplicate after stepsTaken');
}

finish('spotifyLogic');
