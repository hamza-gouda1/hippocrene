// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {createHttpClient} from '../extension/lib/http.js';
import {LyricsClient} from '../extension/lib/lyrics.js';
import {MAX_LYRICS_BYTES} from '../extension/lib/lyricsLogic.js';
import {check, equal, finish, sleep, until} from './support/check.js';

const enc = new TextEncoder();
const requests = [];
const evilRequests = [];
const heldMsgs = new Set();
let route = null;

function reply(msg, status, body, type = 'application/json') {
    msg.set_status(status, null);
    msg.set_response(type, Soup.MemoryUse.COPY, enc.encode(typeof body === 'string' ? body : JSON.stringify(body)));
}

function hold(srv, msg) {
    heldMsgs.add(msg);
    srv.pause_message(msg);
}

function release(srv, msg, status, body) {
    if (!heldMsgs.delete(msg))
        return;
    reply(msg, status, body);
    srv.unpause_message(msg);
}

const server = new Soup.Server();
server.add_handler(null, (srv, msg, path, query) => {
    const h = msg.get_request_headers();
    const rec = {
        method: msg.get_method(),
        path,
        query: {...(query ?? {})},
        ua: h.get_one('User-Agent') ?? '',
        accept: h.get_one('Accept') ?? '',
        cookie: h.get_one('Cookie') ?? '',
        auth: h.get_one('Authorization') ?? '',
        msg,
    };
    requests.push(rec);
    if (route?.(srv, msg, rec))
        return;
    reply(msg, 404, '{}');
});
server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const origin = server.get_uris()[0].to_string().replace(/\/$/, '');

const evil = new Soup.Server();
evil.add_handler(null, (_srv, msg, path) => {
    evilRequests.push(path);
    reply(msg, 200, 'stolen', 'text/plain');
});
evil.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const evilOrigin = evil.get_uris()[0].to_string().replace(/\/$/, '');

const track = n => ({title: `Song ${n}`, artist: 'Band', album: 'Record', lengthUs: 200_000_000});
const SYNCED = {syncedLyrics: '[00:01.00]one\n[00:02.00]two', plainLyrics: 'one\ntwo'};
const SYNCED_LINES = [{ms: 1000, text: 'one'}, {ms: 2000, text: 'two'}];
const paths = () => requests.map(r => r.path);
const titleOf = rec => rec.query.track_name;

function newClient(opts = {}) {
    const client = new LyricsClient({origin, ...opts});
    const events = [];
    client.connect('changed', c => events.push(c.state));
    return {client, events};
}

async function main() {
// ------------------------------------------------------------------ closed: no work at all
{
    requests.length = 0;
    route = () => false;
    const {client, events} = newClient();
    client.setTrack(track(1));
    client.setTrack(track(2));
    await sleep(80);
    equal(requests.length, 0, 'closed: no request');
    check(client._http === null, 'closed: no HTTP client or Soup session is created');
    equal(client.state, 'idle', 'closed: idle');
    equal(client.trackKey.length > 0, true, 'closed: the track key is known');
    check(events.length >= 1, 'closed: a track change emits changed');
    client.setTrack(null);
    equal(client.trackKey, '', 'null track clears the key');
    client.setOpen(true);
    await sleep(60);
    equal(requests.length, 0, 'open without a track: no request');
    client.setTrack({title: 'No artist'});
    client.setTrack({artist: 'No title'});
    await sleep(60);
    equal(requests.length, 0, 'track without a title or artist: no request');
    equal(client.state, 'idle', 'unsearchable track stays idle');
    client.destroy();
}

// ------------------------------------------------------------------ one request per track while open
{
    requests.length = 0;
    route = (_srv, msg, rec) => {
        if (rec.path === '/api/get') {
            reply(msg, 200, SYNCED);
            return true;
        }
        return false;
    };
    const {client, events} = newClient();
    client.setTrack(track(1));
    client.setOpen(true);
    equal(client.state, 'loading', 'opening starts loading');
    check(await until(() => client.state === 'synced'), 'synced lyrics arrive');
    equal(client.lines, SYNCED_LINES, 'synced lines');
    equal(client.message, '', 'no message');
    equal(requests.length, 1, 'one request');
    const r = requests[0];
    equal(r.path, '/api/get', 'asks /api/get');
    equal(r.method, 'GET', 'uses GET');
    equal(Object.keys(r.query).sort(), ['album_name', 'artist_name', 'duration', 'track_name'],
        'sends only the allowed query fields');
    equal(r.query, {track_name: 'Song 1', artist_name: 'Band', album_name: 'Record', duration: '200'},
        'query values');
    equal(r.ua, 'Hippocrene (https://github.com/hamza-gouda1/hippocrene)', 'sends the User-Agent');
    equal(r.accept, 'application/json', 'sends Accept');
    equal(r.cookie, '', 'sends no cookie');
    equal(r.auth, '', 'sends no authorization');
    check(events.includes('loading') && events.at(-1) === 'synced', 'changed fired for loading and synced');

    client.setTrack(track(1));
    client.setTrack({...track(1)});
    client.setOpen(true);
    client.setOpen(false);
    client.setOpen(true);
    await sleep(80);
    equal(requests.length, 1, 'same track, reopened: still one request');
    equal(client.state, 'synced', 'state kept from the cache');
    const key = client.trackKey;
    client.setTrack(track(2));
    check(client.trackKey !== key, 'track key changes with the track');
    check(await until(() => client.state === 'synced' && requests.length === 2), 'second track fetched');
    client.setTrack(track(1));
    equal(client.state, 'synced', 'cached track is shown at once');
    equal(client.lines, SYNCED_LINES, 'cached lines');
    await sleep(60);
    equal(requests.length, 2, 'going back to a cached track does not ask again');
    client.destroy();
}

// ------------------------------------------------------------------ opening after the track is set fetches once
{
    requests.length = 0;
    route = (_srv, msg, rec) => rec.path === '/api/get' && (reply(msg, 200, {plainLyrics: 'la\nla'}), true);
    const {client} = newClient();
    client.setOpen(true);
    client.setTrack(track(3));
    check(await until(() => client.state === 'plain'), 'plain lyrics arrive');
    equal(client.lines, [{ms: -1, text: 'la'}, {ms: -1, text: 'la'}], 'plain lines');
    equal(requests.length, 1, 'track set while open: one request');
    client.destroy();
}

// ------------------------------------------------------------------ 404 -> search, then the cleaned title
{
    requests.length = 0;
    route = (_srv, msg, rec) => {
        if (rec.path === '/api/get') {
            reply(msg, 404, {statusCode: 404});
            return true;
        }
        if (rec.path === '/api/search') {
            if (rec.query.track_name === 'Wanted') {
                reply(msg, 200, [
                    {id: 1, duration: 100, plainLyrics: 'wrong length'},
                    {id: 2, duration: 199, syncedLyrics: '[00:01.00]found', plainLyrics: 'found'},
                    {id: 3, duration: 400, syncedLyrics: '[00:01.00]far'},
                ]);
            } else {
                reply(msg, 200, []);
            }
            return true;
        }
        return false;
    };
    const {client} = newClient();
    client.setOpen(true);
    client.setTrack({title: 'Wanted - Remastered 2011', artist: ['Band', 'Guest'], album: 'Record', lengthUs: 200_000_000});
    check(await until(() => client.state === 'synced'), 'cleaned title finds lyrics');
    equal(client.lines, [{ms: 1000, text: 'found'}], 'the right record was picked');
    equal(paths(), ['/api/get', '/api/search', '/api/search'], 'get, search, search with the cleaned title');
    equal(requests[0].query.artist_name, 'Band, Guest', 'artists joined');
    equal(requests[1].query.track_name, 'Wanted - Remastered 2011', 'first search uses the title as is');
    equal(requests[2].query.track_name, 'Wanted', 'second search uses the cleaned title');
    for (const r of requests.slice(1))
        equal(Object.keys(r.query).sort(), ['artist_name', 'track_name'], 'search sends only title and artist');
    client.destroy();

    // Nothing to clean: one search only, then none.
    requests.length = 0;
    const second = newClient().client;
    second.setOpen(true);
    second.setTrack({title: 'Plain Name', artist: 'Band', lengthUs: 200_000_000});
    check(await until(() => second.state === 'none'), 'no match is none');
    equal(paths(), ['/api/search'], 'no album: skips the exact lookup, searches once');
    equal(second.lines, [], 'none has no lines');
    second.destroy();

    // A search that answers 404 counts as no match, not as an error.
    requests.length = 0;
    route = (_srv, msg) => (reply(msg, 404, '{}'), true);
    const third = newClient().client;
    third.setOpen(true);
    third.setTrack({title: 'X (Live)', artist: 'Band'});
    check(await until(() => third.state === 'none'), 'search 404 is none');
    equal(paths(), ['/api/search', '/api/search'], 'both searches asked');
    third.destroy();

    // LRCLIB answers 400 to an exact lookup it cannot use; that is no match too.
    requests.length = 0;
    route = (_srv, msg, rec) => {
        if (rec.path === '/api/get') {
            reply(msg, 400, '{}');
            return true;
        }
        reply(msg, 200, [{id: 9, duration: 200, plainLyrics: 'via search'}]);
        return true;
    };
    const fourth = newClient().client;
    fourth.setOpen(true);
    fourth.setTrack(track(40));
    check(await until(() => fourth.state === 'plain'), 'exact 400 falls back to the search');
    equal(paths(), ['/api/get', '/api/search'], 'get, then search');
    fourth.destroy();
}

// ------------------------------------------------------------------ instrumental and none are cached
{
    requests.length = 0;
    route = (_srv, msg, rec) => {
        if (rec.path === '/api/get' && rec.query.track_name === 'Song 1') {
            reply(msg, 200, {instrumental: true, plainLyrics: null, syncedLyrics: null});
            return true;
        }
        if (rec.path === '/api/search') {
            reply(msg, 200, []);
            return true;
        }
        return false;
    };
    const {client} = newClient();
    client.setOpen(true);
    client.setTrack(track(1));
    check(await until(() => client.state === 'instrumental'), 'instrumental');
    equal(client.lines, [], 'instrumental has no lines');
    client.setTrack(track(2));
    check(await until(() => client.state === 'none'), 'none');
    const n = requests.length;
    client.setTrack(track(1));
    equal(client.state, 'instrumental', 'instrumental comes from the cache');
    client.setTrack(track(2));
    equal(client.state, 'none', 'none comes from the cache');
    client.setOpen(false);
    client.setOpen(true);
    await sleep(80);
    equal(requests.length, n, 'neither is asked for again');
    client.destroy();
}

// ------------------------------------------------------------------ errors are not cached; retry
{
    requests.length = 0;
    let mode = 'fail';
    route = (_srv, msg, rec) => {
        if (rec.path !== '/api/get')
            return false;
        if (mode === 'fail')
            reply(msg, 500, '{"error":"boom"}');
        else if (mode === 'busy')
            reply(msg, 429, '{}');
        else if (mode === 'bad-json')
            reply(msg, 200, '{not json');
        else
            reply(msg, 200, SYNCED);
        return true;
    };
    const {client} = newClient();
    client.setOpen(true);
    client.setTrack(track(1));
    check(await until(() => client.state === 'error'), 'a 500 is an error');
    equal(client.message, 'Lyrics service unavailable.', 'error message');
    equal(client.errorCode, 'unavailable', 'error code');
    equal(client.lines, [], 'an error has no lines');
    equal(requests.length, 1, 'a 500 is not followed by a search');

    client.setTrack(track(2));
    check(await until(() => client.state === 'error' && requests.length === 2), 'second track errors too');
    client.setTrack(track(1));
    equal(client.state, 'loading', 'the error was not cached: the track starts over');
    check(await until(() => requests.length === 3 && client.state === 'error'), 'it asked again');

    mode = 'ok';
    client.retry();
    equal(client.state, 'loading', 'retry loads again');
    check(await until(() => client.state === 'synced'), 'retry succeeds');
    equal(client.message, '', 'message cleared');
    equal(client.errorCode, '', 'error code cleared');
    equal(requests.length, 4, 'retry made exactly one request');
    client.retry();
    await sleep(60);
    equal(requests.length, 4, 'retry outside an error does nothing');

    mode = 'busy';
    client.setTrack(track(5));
    check(await until(() => client.state === 'error'), '429 is an error');
    equal(client.message, 'Lyrics service is busy. Try again later.', 'busy message');
    mode = 'bad-json';
    client.retry();
    check(await until(() => client.state === 'error' && client.errorCode === 'bad-json'), 'bad JSON is an error');
    equal(client.message, 'Lyrics response could not be read.', 'bad JSON message');

    // Closing and opening the drawer asks again after an error.
    const before = requests.length;
    mode = 'ok';
    client.setOpen(false);
    client.setOpen(true);
    check(await until(() => client.state === 'synced'), 'reopening after an error asks again');
    equal(requests.length, before + 1, 'one request on reopen');

    // retry while closed waits for the drawer.
    mode = 'fail';
    client.setTrack(track(6));
    check(await until(() => client.state === 'error'), 'error again');
    client.setOpen(false);
    client.retry();
    equal(client.state, 'idle', 'retry while closed goes idle');
    client.destroy();
}

// ------------------------------------------------------------------ LRU
{
    requests.length = 0;
    route = (_srv, msg, rec) => rec.path === '/api/get' && (reply(msg, 200, SYNCED), true);
    const {client} = newClient({cacheSize: 2});
    client.setOpen(true);
    for (const n of [1, 2, 3]) {
        client.setTrack(track(n));
        check(await until(() => client.state === 'synced' && requests.length === n), `track ${n} fetched`);
    }
    equal(requests.length, 3, 'three fetches');
    // Cache holds 2 and 3. Using 2 makes 3 the oldest.
    client.setTrack(track(2));
    equal(client.state, 'synced', 'track 2 still cached');
    equal(requests.length, 3, 'track 2 needed no request');
    client.setTrack(track(1));
    check(await until(() => requests.length === 4 && client.state === 'synced'), 'track 1 was evicted and is fetched');
    client.setTrack(track(3));
    check(await until(() => requests.length === 5 && client.state === 'synced'), 'track 3 was the least recently used');
    client.setTrack(track(1));
    equal(client.state, 'synced', 'track 1 now cached');
    equal(requests.length, 5, 'no further request');
    equal(client._cache.size, 2, 'cache never exceeds its size');
    client.destroy();
    const small = new LyricsClient({origin, cacheSize: 0});
    equal(small._cacheSize, 1, 'cache size is at least one');
    small.destroy();
    equal(new LyricsClient({origin})._cacheSize, 8, 'default cache size');
}

// ------------------------------------------------------------------ a track change cancels; stale replies are dropped
{
    requests.length = 0;
    const held = {};
    route = (srv, msg, rec) => {
        if (rec.path !== '/api/get')
            return false;
        if (titleOf(rec) === 'Song 1') {
            held.msg = msg;
            hold(srv, msg);
        } else {
            reply(msg, 200, {plainLyrics: 'second'});
        }
        return true;
    };
    const {client, events} = newClient();
    client.setOpen(true);
    client.setTrack(track(1));
    check(await until(() => held.msg), 'first request is in flight');
    equal(client.state, 'loading', 'loading');
    client.setTrack(track(2));
    check(await until(() => client.state === 'plain'), 'second track shown');
    equal(client.lines[0].text, 'second', 'second track lines');
    const seen = events.length;
    release(server, held.msg, 200, SYNCED);
    await sleep(150);
    equal(client.lines[0].text, 'second', 'the stale reply did not replace the lines');
    equal(client.state, 'plain', 'state unchanged by the stale reply');
    equal(events.length, seen, 'the stale reply emitted nothing');
    client.setTrack(track(1));
    check(await until(() => requests.length === 3), 'the cancelled track was not cached and is asked again');
    release(server, held.msg, 200, SYNCED);
    client.destroy();
}

// ------------------------------------------------------------------ closing cancels
{
    requests.length = 0;
    const held = {};
    route = (srv, msg, rec) => {
        if (rec.path !== '/api/get')
            return false;
        if (!held.msg) {
            held.msg = msg;
            hold(srv, msg);
        } else {
            reply(msg, 200, SYNCED);
        }
        return true;
    };
    const {client, events} = newClient();
    client.setTrack(track(1));
    client.setOpen(true);
    check(await until(() => held.msg), 'request in flight');
    client.setOpen(false);
    equal(client.state, 'idle', 'closing drops loading');
    const seen = events.length;
    release(server, held.msg, 200, SYNCED);
    await sleep(150);
    equal(client.state, 'idle', 'a reply after closing is ignored');
    equal(events.length, seen, 'and emits nothing');
    equal(requests.length, 1, 'no further request while closed');
    client.setOpen(true);
    check(await until(() => client.state === 'synced'), 'reopening fetches again');
    equal(requests.length, 2, 'the cancelled lookup was not cached');
    client.destroy();
}

// ------------------------------------------------------------------ destroy leaves no further requests
{
    requests.length = 0;
    const held = {};
    route = (srv, msg, rec) => {
        if (rec.path !== '/api/get')
            return false;
        held.msg = msg;
        hold(srv, msg);
        return true;
    };
    const {client, events} = newClient();
    client.setTrack(track(1));
    client.setOpen(true);
    check(await until(() => held.msg), 'request in flight');
    client.destroy();
    client.destroy();
    check(client._http === null, 'the HTTP client is gone');
    const seen = events.length;
    release(server, held.msg, 200, SYNCED);
    client.setTrack(track(2));
    client.setOpen(false);
    client.setOpen(true);
    client.retry();
    await sleep(150);
    equal(requests.length, 1, 'no request after destroy');
    equal(events.length, seen, 'no event after destroy');
    equal(client.lines, [], 'no lines after destroy');
    const id = client.connect('changed', () => {});
    client.disconnect(id);

    // An injected client is not ours to destroy.
    let destroyed = 0;
    const fake = {request: async () => ({status: 404, bodyText: '{}', headers: {}}), destroy() { destroyed++; }};
    const injected = new LyricsClient({http: fake, origin});
    injected.destroy();
    equal(destroyed, 0, 'an injected HTTP client is left alone');
}

// ------------------------------------------------------------------ the HTTP client's limits
{
    // Response byte cap.
    requests.length = 0;
    route = (_srv, msg) => (reply(msg, 200, 'x'.repeat(MAX_LYRICS_BYTES + 5000)), true);
    const {client} = newClient();
    client.setOpen(true);
    client.setTrack(track(1));
    check(await until(() => client.state === 'error'), 'an oversized response is an error');
    equal(client.message, 'Lyrics response was too large.', 'too large message');
    equal(client.errorCode, 'too-large', 'too large code');
    client.destroy();

    // Redirects are not followed.
    requests.length = 0;
    evilRequests.length = 0;
    route = (_srv, msg) => {
        msg.set_status(302, null);
        msg.get_response_headers().append('Location', `${evilOrigin}/steal`);
        return true;
    };
    const redirected = newClient().client;
    redirected.setOpen(true);
    redirected.setTrack(track(1));
    check(await until(() => redirected.state === 'error'), 'a redirect is an error');
    equal(redirected.errorCode, 'unavailable', 'redirect code');
    await sleep(100);
    equal(evilRequests.length, 0, 'the redirect target got no request');
    equal(requests.length, 1, 'and nothing was retried');
    redirected.destroy();

    // An origin outside the allowlist is never contacted.
    requests.length = 0;
    const strict = createHttpClient({allowedOrigins: [evilOrigin], timeoutMs: 2000});
    const blocked = new LyricsClient({http: strict, origin});
    blocked.setOpen(true);
    blocked.setTrack(track(1));
    check(await until(() => blocked.state === 'error'), 'a disallowed origin is an error');
    equal(blocked.message, 'Lyrics service unavailable.', 'disallowed origin message');
    await sleep(60);
    equal(requests.length, 0, 'the disallowed origin got no request');
    blocked.destroy();
    strict.destroy();

    // A slow server times out.
    requests.length = 0;
    const held = [];
    route = (srv, msg) => {
        held.push(msg);
        hold(srv, msg);
        return true;
    };
    const quick = createHttpClient({allowedOrigins: [origin], timeoutMs: 200});
    const slow = new LyricsClient({http: quick, origin});
    slow.setOpen(true);
    slow.setTrack(track(1));
    check(await until(() => slow.state === 'error'), 'a slow server times out');
    equal(slow.message, 'Lyrics request timed out.', 'timeout message');
    equal(slow.errorCode, 'timeout', 'timeout code');
    for (const m of held)
        release(server, m, 503, '{}');
    slow.destroy();
    quick.destroy();
}

// ------------------------------------------------------------------ http.js on its own
{
    const generic = createHttpClient({allowedOrigins: [origin], maxBytes: 100, timeoutMs: 2000});
    const codes = {};
    for (const [name, url, handler] of [
        ['disallowed', `${evilOrigin}/x`, null],
        ['redirect', `${origin}/r`, (_s, m) => {
            m.set_status(301, null);
            m.get_response_headers().append('Location', `${evilOrigin}/x`);
            return true;
        }],
        ['big', `${origin}/b`, (_s, m) => (reply(m, 200, 'y'.repeat(500)), true)],
        ['bad url', 'ftp://nope', null],
    ]) {
        route = handler;
        try {
            await generic.request({url});
        } catch (e) {
            codes[name] = [e.code, e.message];
        }
    }
    equal(codes.disallowed?.[0], 'disallowed-origin', 'http.js blocks other origins');
    check(codes.disallowed?.[1].startsWith('Blocked request to disallowed origin'), 'generic disallowed message');
    equal(codes.redirect, ['redirect-blocked', 'Blocked HTTP redirect (301).'], 'http.js blocks redirects');
    equal(codes.big, ['response-too-large', 'Response exceeded size limit.'], 'generic size message has no service name');
    equal(codes['bad url']?.[0], 'disallowed-origin', 'unparseable URLs never get past the allowlist');
    generic.destroy();
    let gone = null;
    try {
        await generic.request({url: `${origin}/x`});
    } catch (e) {
        gone = e;
    }
    equal([gone?.code, gone?.message], ['cancelled', 'HTTP client destroyed.'], 'a destroyed client refuses');

    const custom = createHttpClient({
        allowedOrigins: [origin], userAgent: 'Custom/1', messages: {'response-too-large': 'Too big!'}, maxBytes: 10,
    });
    requests.length = 0;
    route = (_s, m) => (reply(m, 200, 'z'.repeat(100)), true);
    let err = null;
    try {
        await custom.request({url: `${origin}/c`});
    } catch (e) {
        err = e;
    }
    equal(err?.message, 'Too big!', 'messages can be replaced');
    equal(requests[0]?.ua, 'Custom/1', 'userAgent can be set');
    custom.destroy();
}
}

const loop = GLib.MainLoop.new(null, false);
main().catch(e => {
    check(false, `unexpected lyrics test error: ${e.message ?? e}\n${e.stack ?? ''}`);
}).finally(() => {
    for (const m of [...heldMsgs]) {
        try {
            release(server, m, 503, '{}');
        } catch (_e) {
            // Already released.
        }
    }
    server.disconnect();
    evil.disconnect();
    loop.quit();
});
loop.run();
finish('lyrics');
