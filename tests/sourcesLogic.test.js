// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run, loadLib} from './support/kit.js';

const S = await loadLib('sourcesLogic.js');

const player = (id, identity, desktopEntry = '', status = 'Paused') =>
    ({id, identity, desktopEntry, status});
const stream = (id, name, appId = '', extra = {}) =>
    ({id, name, appId, iconName: '', volume: 1, muted: false, ...extra});

test('player alone', () => {
    const e = S.mergeSources([player('org.mpris.MediaPlayer2.vlc', 'VLC', 'vlc', 'Playing')], []);
    eq(e, [{key: 'media:org.mpris.MediaPlayer2.vlc', name: 'VLC', appId: 'vlc',
        kind: 'media', playerId: 'org.mpris.MediaPlayer2.vlc', streamIds: [], playing: true}]);
});

test('match by desktop entry, ignoring case and .desktop', () => {
    const p = player('b.one', 'Firefox', 'Firefox.desktop');
    const e = S.mergeSources([p], [stream(4, 'Whatever', 'firefox')]);
    eq(e.length, 1);
    eq(e[0].streamIds, [4]);
});

test('match by exact case-insensitive name', () => {
    const e = S.mergeSources([player('b.one', 'Spotify')], [stream(9, ' spotify ')]);
    eq(e.length, 1);
    eq(e[0].streamIds, [9]);
});

test('never match on a partial name', () => {
    const e = S.mergeSources([player('b.one', 'Mozilla Firefox')], [stream(1, 'Firefox')]);
    eq(e.map(x => x.kind), ['media', 'stream']);
});

test('browser bus-name suffix does not matter', () => {
    const e = S.mergeSources(
        [player('org.mpris.MediaPlayer2.firefox.instance123', 'Firefox', 'firefox')],
        [stream(1, 'Firefox', 'firefox')]);
    eq(e.length, 1);
    eq(e[0].streamIds, [1]);
});

test('desktop entry wins over a name that points elsewhere', () => {
    const a = player('b.a', 'Same', 'app.a');
    const b = player('b.b', 'Other', 'app.b');
    const e = S.mergeSources([a, b], [stream(1, 'Other', 'app.a')]);
    eq(e[0].streamIds, [1]);
    eq(e[1].streamIds, []);
});

test('two players with the same name stay separate', () => {
    const e = S.mergeSources([player('b.1', 'Chrome'), player('b.2', 'Chrome')], []);
    eq(e.map(x => x.key), ['media:b.1', 'media:b.2']);
});

test('ambiguous stream stays its own entry', () => {
    const e = S.mergeSources([player('b.1', 'Chrome', 'chrome'), player('b.2', 'Chrome', 'chrome')],
        [stream(7, 'Chrome', 'chrome')]);
    eq(e.length, 3);
    eq(e[0].streamIds, []);
    eq(e[1].streamIds, []);
    eq(e[2].kind, 'stream');
    eq(e[2].key, 'stream:app:chrome');
});

test('ambiguous by name only', () => {
    const e = S.mergeSources([player('b.1', 'Chrome'), player('b.2', 'Chrome')], [stream(7, 'chrome')]);
    eq(e.length, 3);
});

test('streams of one app share an entry; stable keys', () => {
    const a = S.mergeSources([], [stream(1, 'App', 'org.app'), stream(2, 'App', 'org.app')]);
    eq(a.length, 1);
    eq(a[0].streamIds, [1, 2]);
    const b = S.mergeSources([], [stream(55, 'App', 'org.app')]);
    eq(a[0].key, b[0].key);
});

test('unnamed streams fall back to name, then to id', () => {
    eq(S.mergeSources([], [stream(3, 'Radio', '')])[0].key, 'stream:name:radio');
    eq(S.mergeSources([], [stream(3, '', '')])[0].key, 'stream:id:3');
});

test('stream is playing only when the output runs and it is audible', () => {
    const playing = (streams, running, players = []) =>
        S.mergeSources(players, streams, running).filter(e => e.kind === 'stream').map(e => e.playing);
    eq(playing([stream(1, 'A', 'a')], true), [true]);
    eq(playing([stream(1, 'A', 'a')], false), [false]);
    eq(playing([stream(1, 'A', 'a')], undefined), [false]);
    eq(playing([stream(1, 'A', 'a', {muted: true})], true), [false]);
    eq(playing([stream(1, 'A', 'a', {volume: 0})], true), [false]);
    eq(playing([stream(1, 'A', 'a', {volume: NaN})], true), [false]);
});

test('one audible stream is enough for its entry', () => {
    const e = S.mergeSources([], [stream(1, 'A', 'a', {muted: true}), stream(2, 'A', 'a')], true);
    eq(e.length, 1);
    eq(e[0].playing, true);
});

test('only the audible app is credited when output runs', () => {
    const e = S.mergeSources([], [stream(1, 'A', 'a', {muted: true}), stream(2, 'B', 'b')], true);
    eq(e.map(x => x.playing), [false, true]);
});

test('sound that could come from a playing media entry is not credited to a stream', () => {
    const p = player('b.1', 'Music', 'music', 'Playing');
    const e = S.mergeSources([p], [stream(5, 'Game', 'game')], true);
    eq(e.map(x => [x.kind, x.playing]), [['media', true], ['stream', false]]);
    const paused = S.mergeSources([{...p, status: 'Paused'}], [stream(5, 'Game', 'game')], true);
    eq(paused.map(x => [x.kind, x.playing]), [['media', false], ['stream', true]]);
});

test('a media entry reports its own state whatever the output does', () => {
    const p = player('b.1', 'Music', 'music', 'Playing');
    eq(S.mergeSources([p], [stream(1, 'x', 'music', {muted: true})], false)[0].playing, true);
    eq(S.mergeSources([{...p, status: 'Paused'}], [stream(1, 'x', 'music')], true)[0].playing, false);
});

test('garbage input is safe and output is deterministic', () => {
    eq(S.mergeSources(null, undefined), []);
    const p = [player('b.1', 'X', 'x')];
    const s = [stream(1, 'X', 'x'), stream(2, 'Y', 'y')];
    eq(S.mergeSources(p, s), S.mergeSources(p, s));
});

const m = (key, playing) => ({key, kind: 'media', playing});
const st = (key, playing) => ({key, kind: 'stream', playing});

test('pickActive: keeps previous while it plays', () => {
    eq(S.pickActive([m('a', true), m('b', true)], 'b').key, 'b');
    eq(S.pickActive([m('a', true), st('s', true)], 's').key, 's');
});

test('pickActive: otherwise a playing media entry', () => {
    eq(S.pickActive([m('a', false), m('b', true)], 'a').key, 'b');
    eq(S.pickActive([st('s', true), m('b', true)], 's').key, 's');
    eq(S.pickActive([st('s', false), m('b', true)], null).key, 'b');
});

test('pickActive: a playing stream comes after playing media and before an idle previous', () => {
    eq(S.pickActive([m('a', false), st('s', true)], 'a').key, 's');
    eq(S.pickActive([m('a', false), st('s', true), m('b', true)], 'a').key, 'b');
    eq(S.pickActive([st('s', true), st('t', true)], null).key, 's');
    eq(S.pickActive([m('a', false), st('s', true)], 's').key, 's');
});

test('pickActive: otherwise the previous entry if it exists', () => {
    eq(S.pickActive([m('a', false), m('b', false)], 'b').key, 'b');
    eq(S.pickActive([m('a', false), st('s', false)], 's').key, 's');
});

test('pickActive: otherwise any media, then any stream, then null', () => {
    eq(S.pickActive([st('s', false), m('a', false)], 'gone').key, 'a');
    eq(S.pickActive([st('s', false), st('t', false)], null).key, 's');
    eq(S.pickActive([], 'a'), null);
    eq(S.pickActive(null, null), null);
});

await run('sourcesLogic');
