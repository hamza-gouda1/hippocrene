// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run, loadLib} from './support/kit.js';

const L = await loadLib('mprisLogic.js');

test('empty and garbage input give defaults', () => {
    const d = {trackId: '', title: '', artist: '', album: '', artUrl: '', url: '', lengthUs: 0};
    for (const bad of [undefined, null, 5, 'x', [], {}])
        eq(L.parseMetadata(bad), d);
});

test('plain fields are read', () => {
    const m = L.parseMetadata({
        'mpris:trackid': '/t/1', 'xesam:title': 'T', 'xesam:album': 'A',
        'mpris:artUrl': 'file:///a.png', 'xesam:url': 'file:///a.ogg',
        'mpris:length': 1000,
    });
    eq(m, {trackId: '/t/1', title: 'T', artist: '', album: 'A',
        artUrl: 'file:///a.png', url: 'file:///a.ogg', lengthUs: 1000});
});

test('length: every type, negative, NaN, huge', () => {
    const len = v => L.parseMetadata({'mpris:length': v}).lengthUs;
    eq(len(5_000_000), 5_000_000);
    eq(len(2.9), 2);
    eq(len('7000'), 7000);
    eq(len(12n), 12);
    eq(len(-12n), 0);
    eq(len(-5), 0);
    eq(len(NaN), 0);
    eq(len(Infinity), 0);
    eq(len('abc'), 0);
    eq(len('-4'), 0);
    eq(len(null), 0);
    eq(len({}), 0);
    eq(len(1e300), Number.MAX_SAFE_INTEGER);
    eq(len(2n ** 80n), Number.MAX_SAFE_INTEGER);
});

test('artist: string, array, non-strings', () => {
    const a = v => L.parseMetadata({'xesam:artist': v}).artist;
    eq(a('Solo'), 'Solo');
    eq(a(['A', 'B']), 'A, B');
    eq(a(['A', 3, null, {}, '', 'C']), 'A, C');
    eq(a(5), '');
    eq(a([]), '');
});

test('track id: missing and NoTrack are empty', () => {
    const t = v => L.parseMetadata({'mpris:trackid': v}).trackId;
    eq(t(undefined), '');
    eq(t(L.NO_TRACK), '');
    eq(t(7), '');
    eq(t('/x'), '/x');
});

test('strings are cut to 512 code points without splitting one', () => {
    const emoji = '\u{1F600}';
    const m = L.parseMetadata({'xesam:title': emoji.repeat(600)});
    eq(Array.from(m.title).length, 512);
    assert(!/[\uD800-\uDBFF]$/.test(m.title), 'ends in a lone surrogate');
    eq(L.parseMetadata({'xesam:title': 'a'.repeat(600)}).title.length, 512);
});

test('arabic text is kept intact', () => {
    const s = 'مرحبا بالعالم';
    eq(L.parseMetadata({'xesam:title': s}).title, s);
});

test('status, shuffle, loop, volume', () => {
    eq(L.parseStatus('Playing'), 'Playing');
    eq(L.parseStatus('bogus'), 'Stopped');
    eq(L.parseStatus(undefined), 'Stopped');
    eq(L.parseShuffle(true), true);
    eq(L.parseShuffle('yes'), null);
    eq(L.parseLoop('Track'), 'Track');
    eq(L.parseLoop('Nope'), null);
    eq(L.parseVolume(0.5), 0.5);
    eq(L.parseVolume(3), 1);
    eq(L.parseVolume(-1), 0);
    eq(L.parseVolume(NaN), null);
    eq(L.parseVolume('1'), null);
});

test('can: CanControl false turns everything off', () => {
    const all = {CanControl: true, CanPlay: true, CanPause: true, CanGoNext: true,
        CanGoPrevious: true, CanSeek: true};
    eq(L.parseCan(all, {CanRaise: true}),
        {play: true, pause: true, next: true, previous: true, seek: true, raise: true, control: true});
    eq(L.parseCan({...all, CanControl: false}, {}).play, false);
    eq(L.parseCan({CanPlay: 1}, null).play, false);
});

test('clampPosition', () => {
    eq(L.clampPosition(50, 100), 50);
    eq(L.clampPosition(500, 100), 100);
    eq(L.clampPosition(-5, 100), 0);
    eq(L.clampPosition(500, 0), 500);
    eq(L.clampPosition(NaN, 100), null);
    eq(L.clampPosition('3', 100), null);
    eq(L.clampPosition(1e300, 0), Number.MAX_SAFE_INTEGER);
    eq(L.parsePosition(5_000_000n), 5_000_000);
    eq(L.parsePosition(2n ** 80n), Number.MAX_SAFE_INTEGER);
    eq(L.parsePosition(-1n), null);
});

test('long URLs up to MAX_URL stay intact and oversized ones are dropped', () => {
    const ok = `https://cdn.example.com/art?sig=${'a'.repeat(1200)}`;
    const m = L.parseMetadata({'mpris:artUrl': ok, 'xesam:url': ok});
    eq(m.artUrl, ok);
    eq(m.url, ok);
    const tooLong = `https://cdn.example.com/${'a'.repeat(L.MAX_URL)}`;
    const dropped = L.parseMetadata({'mpris:artUrl': tooLong, 'xesam:url': tooLong});
    eq(dropped.artUrl, '');
    eq(dropped.url, '');
});

test('huge artist array is bounded cleanly', () => {
    const big = new Array(50_000).fill('Artist Name');
    const out = L.parseMetadata({'xesam:artist': big}).artist;
    eq(out.length, L.MAX_TEXT);
});

test('parseRate clamps valid positive rates and rejects invalid input', () => {
    eq(L.parseRate(2), 2);
    eq(L.parseRate(0.5), 0.5);
    eq(L.parseRate(100), 16);
    eq(L.parseRate(0.001), 0.0625);
    for (const bad of [0, -1, NaN, Infinity, -Infinity, '2', null, undefined])
        eq(L.parseRate(bad), 1, `rate ${String(bad)}`);
});

test('isObjectPath validates D-Bus object paths', () => {
    assert(L.isObjectPath('/'));
    assert(L.isObjectPath('/org/mpris/track_1'));
    for (const bad of ['', 'no-leading-slash', '/bad-hyphen', '/trailing/', '/a//b', '/bad space', 42, null])
        assert(!L.isObjectPath(bad), `path ${String(bad)}`);
});

test('parseRoot and malformed GVariant unpack', () => {
    eq(L.parseRoot({Identity: 'Spotify', DesktopEntry: 'spotify'}),
        {identity: 'Spotify', desktopEntry: 'spotify'});
    eq(L.parseRoot(null), {identity: '', desktopEntry: ''});
    const broken = {deepUnpack() {
        throw new Error('boom');
    }};
    eq(L.parseMetadata({'xesam:title': broken}).title, '');
});

test('can: CanControl false turns all playback flags off while keeping raise', () => {
    const all = {CanControl: true, CanPlay: true, CanPause: true, CanGoNext: true,
        CanGoPrevious: true, CanSeek: true};
    eq(L.parseCan({...all, CanControl: false}, {CanRaise: true}),
        {play: false, pause: false, next: false, previous: false, seek: false, raise: true, control: false});
});

test('eq catches NaN/Infinity vs null mismatches', () => {
    let caught = false;
    try {
        eq(NaN, null);
    } catch (e) {
        caught = true;
    }
    assert(caught, 'eq(NaN, null) must fail');
});

test('bus names to ignore', () => {
    assert(L.isIgnoredBusName('org.mpris.MediaPlayer2.playerctld'));
    assert(!L.isIgnoredBusName('org.mpris.MediaPlayer2.vlc'));
});

await run('mprisLogic');
