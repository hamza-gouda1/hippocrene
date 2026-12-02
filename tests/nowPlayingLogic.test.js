// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run} from './support/kit.js';

import {
    CARD_KEYS, PositionClock, Throttle, artKey, buildCan, classifyCardKey,
    controlMode, cssColor, formatTime, nextLoop, subtitleOf, titleOf,
    trackKey, untilNextSecond,
} from '../extension/lib/nowPlayingLogic.js';

const S = 1e6;

test('clock advances only while playing', () => {
    const c = new PositionClock();
    c.sync(10 * S, 100 * S, true, 1);
    eq(c.read(105 * S), 15 * S);
    c.sync(10 * S, 100 * S, false, 1);
    eq(c.read(150 * S), 10 * S);
});

test('clock follows the rate and falls back to 1', () => {
    const c = new PositionClock();
    c.sync(0, 0, true, 2);
    eq(c.read(3 * S), 6 * S);
    for (const bad of [0, -1, NaN, 'x', undefined, null]) {
        c.sync(0, 0, true, bad);
        eq(c.read(3 * S), 3 * S, `rate ${bad}`);
    }
});

test('clock stays between zero and the length', () => {
    const c = new PositionClock();
    c.setLength(20 * S);
    c.sync(18 * S, 0, true, 1);
    eq(c.read(10 * S), 20 * S);
    c.sync(-5, 0, true, 1);
    eq(c.read(0), 0);
    c.setLength(0);
    c.sync(18 * S, 0, true, 1);
    eq(c.read(10 * S), 28 * S, 'unknown length');
    eq(c.read(-10 * S), 18 * S, 'time never runs backwards');
});

test('clock ignores junk', () => {
    const c = new PositionClock();
    c.setLength(NaN);
    c.sync(NaN, NaN, true, 1);
    eq(c.read(NaN), 0);
    eq(c.read(undefined), 0);
});

test('formatTime', () => {
    eq(formatTime(0), '0:00');
    eq(formatTime(59.9 * S), '0:59');
    eq(formatTime(61 * S), '1:01');
    eq(formatTime(3600 * S), '1:00:00');
    eq(formatTime(3725 * S), '1:02:05');
    eq(formatTime(-4), '0:00');
    eq(formatTime(NaN), '0:00');
});

test('untilNextSecond is aligned to the displayed second', () => {
    eq(untilNextSecond(1.25 * S), 0.75 * S);
    eq(untilNextSecond(1.25 * S, 2), 0.375 * S);
    eq(untilNextSecond(1.25 * S, 0), 0.75 * S);
    eq(untilNextSecond(1.25 * S, -2), 0.75 * S);
    assert(untilNextSecond(1.9999 * S) >= 20000);
    eq(untilNextSecond(NaN, NaN), S);
});

test('loop cycles through all modes', () => {
    eq(nextLoop('None'), 'Playlist');
    eq(nextLoop('Playlist'), 'Track');
    eq(nextLoop('Track'), 'None');
    eq(nextLoop(null), 'Playlist');
});

test('buildCan is safe for anything', () => {
    for (const p of [null, undefined, {}, {can: null}, {can: 5}]) {
        const can = buildCan(p);
        for (const [k, v] of Object.entries(can))
            eq(typeof v, 'boolean', k);
        assert(!can.play && !can.seek && !can.control);
    }
    const ok = {can: {play: true, pause: true, next: true, previous: true,
        seek: true, raise: true, control: true}, shuffle: false, loop: 'None'};
    const can = buildCan(ok, 0.5);
    assert(can.shuffle && can.loop && can.volume && can.next);
    const locked = buildCan({...ok, can: {...ok.can, control: false}}, null);
    assert(!locked.play && !locked.next && !locked.seek && !locked.shuffle);
    assert(locked.raise, 'raising does not need control');
    assert(!locked.volume);
    assert(!buildCan({...ok, shuffle: null}).shuffle);
    assert(!buildCan({...ok, loop: 'Bogus'}).loop);
    assert(!buildCan(ok, undefined).volume, 'undefined volume is not controllable');
    assert(!buildCan(ok, NaN).volume, 'NaN volume is not controllable');
    assert(buildCan(ok, 0).volume, 'zero volume is still controllable');
});

test('controlMode', () => {
    const media = {kind: 'media'};
    eq(controlMode(null, {}), 'stream');
    eq(controlMode({kind: 'stream'}, {next: true}), 'stream');
    eq(controlMode(media, {next: true, seek: true}), 'full');
    eq(controlMode(media, {previous: true}), 'full');
    eq(controlMode(media, {seek: true, play: true}), 'seek');
    eq(controlMode(media, {play: true}), 'play');
    eq(controlMode(media, {}), 'stream');
});

test('title and subtitle fall back', () => {
    eq(titleOf({title: '  Song '}, {name: 'App'}), 'Song');
    eq(titleOf({title: ''}, {name: 'App'}), 'App');
    eq(titleOf(null, {name: 'App'}), 'App');
    eq(titleOf(null, null), '');
    eq(subtitleOf({artist: 'A', album: 'B'}), 'A · B');
    eq(subtitleOf({artist: 'A', album: 'A'}), 'A');
    eq(subtitleOf({artist: '', album: 'B'}), 'B');
    eq(subtitleOf(null), '');
});

test('artKey and trackKey', () => {
    eq(artKey('file:///a.png', 296), '296|file:///a.png');
    eq(artKey('', 296), null);
    eq(artKey(null, 296), null);
    assert(artKey('a', 1) !== artKey('a', 2));
    assert(trackKey('p', {trackId: '1'}) !== trackKey('p', {trackId: '2'}));
    assert(trackKey('p', {trackId: '1'}) !== trackKey('q', {trackId: '1'}));
    assert(trackKey('p', {url: 'file:///a'}) !== trackKey('p', {url: 'file:///b'}));
    assert(trackKey('p', {title: 'A'}) !== trackKey('p', {title: 'B'}));
    eq(trackKey('p', null), trackKey('p', {}));
});

test('cssColor clamps', () => {
    eq(cssColor([1, 0, 0.5]), 'rgb(255, 0, 128)');
    eq(cssColor([2, -1, NaN]), 'rgb(255, 0, 255)');
    eq(cssColor(null), 'rgb(255, 255, 255)');
});

test('Throttle sends the first value, holds the rest, never loses the last', () => {
    const t = new Throttle(33);
    eq(t.offer(0.1, 1000), 0.1);
    eq(t.offer(0.2, 1010), null);
    eq(t.offer(0.3, 1020), null);
    assert(t.pending);
    eq(t.remaining(1020), 13);
    eq(t.take(1025), null);
    eq(t.take(1033), 0.3);
    assert(!t.pending);
    eq(t.remaining(1040), -1);
    eq(t.offer(0.4, 1040), null, 'still inside the interval');
    eq(t.flush(1041), 0.4);
    eq(t.flush(1042), null);
});

test('Throttle sends at most one value per interval over a long drag', () => {
    const t = new Throttle(33);
    const sent = [];
    let last = null;
    for (let ms = 0; ms < 1000; ms++) {
        last = ms / 1000;
        const v = t.offer(last, ms) ?? t.take(ms);
        if (v !== null)
            sent.push([ms, v]);
    }
    assert(sent.length <= 31, `${sent.length} sends`);
    const final = t.flush(1000);
    eq(final ?? sent.at(-1)[1], last);
});

test('classifyCardKey handles Space, Play/Pause, modifiers, Enter, Tab and arrows', () => {
    const toggle = {symbol: CARD_KEYS.SPACE, canPlay: true, canPause: true, playing: false};
    eq(classifyCardKey(toggle), 'toggle-play', 'Space plays when paused and canPlay');
    eq(classifyCardKey({...toggle, playing: true}), 'toggle-play', 'Space pauses when playing and canPause');
    eq(classifyCardKey({symbol: CARD_KEYS.KP_SPACE, canPlay: true, canPause: false, playing: false}),
        'toggle-play', 'KP_Space toggles play');
    eq(classifyCardKey({symbol: CARD_KEYS.AUDIO_PLAY, canPlay: true, canPause: true, playing: true}),
        'toggle-play', 'AudioPlay toggles playback');
    eq(classifyCardKey({symbol: CARD_KEYS.AUDIO_PAUSE, canPlay: true, canPause: true, playing: true}),
        'toggle-play', 'AudioPause toggles playback');

    eq(classifyCardKey({symbol: CARD_KEYS.SPACE, canPlay: true, canPause: false, playing: true}),
        'consume', 'Space consumes without toggling when playing and !canPause');
    eq(classifyCardKey({symbol: CARD_KEYS.SPACE, canPlay: false, canPause: false, playing: false}),
        'consume', 'Space consumes without acting on uncontrollable or stream sources');
    eq(classifyCardKey({symbol: CARD_KEYS.AUDIO_PLAY, canPlay: false, canPause: false, playing: false}),
        'consume', 'AudioPlay consumes without acting when uncontrollable');

    eq(classifyCardKey({...toggle, hasModifier: true}), 'propagate', 'Space with modifier propagates');
    for (const sym of [0xff0d, 0xff8d, 0xff09, 0xff1b, 0xff51, 0xff53]) {
        eq(classifyCardKey({symbol: sym, canPlay: true, canPause: true, playing: false}),
            'propagate', `navigation/activation key 0x${sym.toString(16)} propagates`);
    }
});

await run('nowPlayingLogic');
