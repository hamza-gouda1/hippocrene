// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {
    LRCLIB_ORIGIN, MAX_LINES, MAX_LINE_CHARS, MAX_LYRICS_BYTES,
    buildQuery, cleanTitle, lineIndexAt, lyricSeekUs, parseLrc, parseLrclibItem, pickResult,
    searchQuery, trackKey, trackQuery,
} from '../extension/lib/lyricsLogic.js';
import {isAllowedUrl} from '../extension/lib/urlLogic.js';
import {check, equal, finish} from './support/check.js';

equal(LRCLIB_ORIGIN, 'https://lrclib.net', 'origin');
equal(MAX_LYRICS_BYTES, 262144, 'byte cap');
equal(MAX_LINES, 500, 'line cap');
equal(MAX_LINE_CHARS, 300, 'character cap');

// ---------------------------------------------------------------- parseLrc: stamps
{
    const r = parseLrc('[00:01.50]one\n[00:02.5]two\n[00:03:25]three\n[00:04]four\n[01:05.123]five');
    equal(r.synced, true, 'stamped text is synced');
    equal(r.lines, [
        {ms: 1500, text: 'one'},
        {ms: 2500, text: 'two'},
        {ms: 3250, text: 'three'},
        {ms: 4000, text: 'four'},
        {ms: 65123, text: 'five'},
    ], 'xx, x, :xx, none and xxx fractions');
}
equal(parseLrc('[00:01.05]a').lines[0].ms, 1050, 'two digits are hundredths');
equal(parseLrc('[00:01.5]a').lines[0].ms, 1500, 'one digit is tenths');
equal(parseLrc('[100:00.00]a').lines[0].ms, 6000000, 'three-digit minutes');
equal(parseLrc('[00:75.00]a').lines, [{ms: -1, text: '[00:75.00]a'}], 'seconds over 59 are not a stamp');
equal(parseLrc('[0:1.2]a').lines[0].ms, 1200, 'short fields');

// Several stamps on one line repeat it; the result is sorted.
{
    const r = parseLrc('[00:30.00][00:10.00][00:20.00]chorus\n[00:15.00]verse');
    equal(r.lines.map(l => `${l.ms}:${l.text}`),
        ['10000:chorus', '15000:verse', '20000:chorus', '30000:chorus'], 'repeated stamps sorted');
}
{
    const r = parseLrc('[00:05.00]first\n[00:05.00]second\n[00:05.00]third');
    equal(r.lines.map(l => l.text), ['first', 'second', 'third'], 'sort is stable for equal times');
}
equal(parseLrc('[00:09.00]late\n[00:01.00]early').lines.map(l => l.text), ['early', 'late'], 'out of order lines');
equal(parseLrc('  [00:01.00]  padded  ').lines, [{ms: 1000, text: 'padded'}], 'whitespace is trimmed');
equal(parseLrc('[00:01.00]a [b] c').lines[0].text, 'a [b] c', 'brackets inside the text stay');

// Empty stamped lines are breaks and stay.
equal(parseLrc('[00:01.00]a\n[00:02.00]\n[00:03.00]b').lines,
    [{ms: 1000, text: 'a'}, {ms: 2000, text: ''}, {ms: 3000, text: 'b'}], 'empty stamped line kept');
equal(parseLrc('[00:01.00]a\nno stamp here\n[00:02.00]b').lines.map(l => l.text), ['a', 'b'],
    'unstamped lines of a synced text are dropped');

// ---------------------------------------------------------------- offset and metadata
{
    const r = parseLrc('[offset:+500]\n[00:01.00]a\n[00:00.20]b');
    equal(r.lines, [{ms: 0, text: 'b'}, {ms: 500, text: 'a'}], 'positive offset shifts earlier, clamped at 0');
}
equal(parseLrc('[offset:-250]\n[00:01.00]a').lines[0].ms, 1250, 'negative offset shifts later');
equal(parseLrc('[00:01.00]a\n[offset: 100]').lines[0].ms, 900, 'offset after the lines still applies');
equal(parseLrc('[offset:abc]\n[00:01.00]a').lines[0].ms, 1000, 'bad offset ignored');
equal(parseLrc('[00:00.00]a').lines[0].ms, 0, 'zero');
{
    const r = parseLrc([
        '[ar:Artist]', '[ti:Title]', '[al:Album]', '[by:Someone]', '[au:Author]',
        '[length:03:30]', '[re:Tool]', '[ve:1.0]', '[00:01.00]a',
    ].join('\n'));
    equal(r.lines, [{ms: 1000, text: 'a'}], 'metadata tags are not lines');
    equal(r.synced, true, 'metadata does not stop sync');
}
equal(parseLrc('[AR:Artist]\n[00:01.00]a').lines.length, 1, 'metadata names are case-insensitive');
equal(parseLrc('[ti:Song][00:01.00]a').lines, [{ms: 1000, text: 'a'}], 'metadata before a stamp on one line');
equal(parseLrc('[00:01.00][ar:X]a').lines[0].text, 'a', 'metadata after a stamp on one line');
equal(parseLrc('[ar:X]\n[ti:Y]').lines, [], 'metadata alone is empty');

// ---------------------------------------------------------------- enhanced word stamps
equal(parseLrc('[00:01.00]<00:01.00>Hello <00:01.50>world').lines[0].text, 'Hello world', 'word stamps stripped');
equal(parseLrc('[00:01.00]<00:01.00> Hello  <00:01.50> world <00:02.00>').lines[0].text, 'Hello world',
    'spaces around word stamps collapse');
equal(parseLrc('[00:01.00]a <b> c').lines[0].text, 'a <b> c', 'other angle brackets stay');

// ---------------------------------------------------------------- line endings, BOM, caps
equal(parseLrc('﻿[00:01.00]a\r\n[00:02.00]b\r\n').lines.map(l => l.text), ['a', 'b'], 'BOM and CRLF');
equal(parseLrc('[00:01.00]a\r[00:02.00]b').lines.map(l => l.text), ['a', 'b'], 'bare CR');
equal(parseLrc('﻿first\nsecond').lines.map(l => l.text), ['first', 'second'], 'BOM on plain text');
{
    const text = Array.from({length: 800}, (_, i) => `[${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.00]l${i}`).join('\n');
    const r = parseLrc(text);
    equal(r.lines.length, MAX_LINES, 'line cap on synced text');
    equal(r.lines[499].text, 'l499', 'cap keeps the earliest lines');
}
{
    const r = parseLrc(Array.from({length: 900}, (_, i) => `row ${i}`).join('\n'));
    equal(r.lines.length, MAX_LINES, 'line cap on plain text');
}
{
    const many = `${Array.from({length: 5000}, () => '[00:01.00]').join('')}x`;
    const r = parseLrc(many);
    check(r.lines.length <= MAX_LINES, 'thousands of stamps on one line stay capped');
}
{
    const r = parseLrc(`[00:01.00]${'x'.repeat(1000)}`);
    equal(r.lines[0].text.length, MAX_LINE_CHARS, 'character cap');
    const e = parseLrc(`[00:01.00]${'a'.repeat(MAX_LINE_CHARS - 1)}\u{1F600}`);
    equal(e.lines[0].text, 'a'.repeat(MAX_LINE_CHARS - 1), 'character cap does not split an emoji');
    equal(parseLrc('x'.repeat(1000)).lines[0].text.length, MAX_LINE_CHARS, 'character cap on plain text');
}
{
    const big = '[00:01.00]a\n'.repeat(MAX_LYRICS_BYTES);
    const r = parseLrc(big);
    equal(r.lines.length, MAX_LINES, 'oversized input is bounded');
}

// ---------------------------------------------------------------- plain text and junk
{
    const r = parseLrc('\n\nline one\n\nline two\n[Chorus]\nline three\n\n\n');
    equal(r.synced, false, 'plain text is not synced');
    equal(r.lines.map(l => l.text), ['line one', '', 'line two', '[Chorus]', 'line three'],
        'plain keeps inner breaks and section names, trims the ends');
    check(r.lines.every(l => l.ms === -1), 'plain lines have ms -1');
}
equal(parseLrc('[ar:X]\nplain\n[by:Y]').lines.map(l => l.text), ['plain'], 'metadata is dropped from plain text');
for (const bad of ['', null, undefined, 5, {}, []])
    equal(parseLrc(bad), {lines: [], synced: false}, `parseLrc(${JSON.stringify(bad)})`);

// ---------------------------------------------------------------- lineIndexAt
{
    const lines = [{ms: 0, text: 'a'}, {ms: 1000, text: 'b'}, {ms: 1000, text: 'c'}, {ms: 5000, text: 'd'}];
    equal(lineIndexAt(lines, 0), 0, 'at the first line');
    equal(lineIndexAt(lines, 999), 0, 'just before the second');
    equal(lineIndexAt(lines, 1000), 2, 'on a shared stamp takes the last');
    equal(lineIndexAt(lines, 4999), 2, 'just before the last');
    equal(lineIndexAt(lines, 5000), 3, 'on the last');
    equal(lineIndexAt(lines, 9e9), 3, 'far after the last');
    equal(lineIndexAt(lines, -1), -1, 'negative time');
    equal(lineIndexAt(lines, NaN), -1, 'NaN time');
    const late = [{ms: 500, text: 'a'}, {ms: 900, text: 'b'}];
    equal(lineIndexAt(late, 0), -1, 'before the first line');
    equal(lineIndexAt(late, 499), -1, 'one ms before the first line');
    equal(lineIndexAt(late, 500), 0, 'on the first line');
    equal(lineIndexAt([{ms: 7, text: 'x'}], 7), 0, 'single line, on it');
    equal(lineIndexAt([], 100), -1, 'no lines');
    equal(lineIndexAt(null, 100), -1, 'null lines');
    equal(lineIndexAt([{ms: -1, text: 'p'}, {ms: -1, text: 'q'}], 100), -1, 'plain lines never match');
    const many = Array.from({length: 500}, (_, i) => ({ms: i * 10, text: String(i)}));
    let ok = true;
    for (let t = 0; t < 5100; t += 7) {
        const expect = Math.min(499, Math.floor(t / 10));
        if (lineIndexAt(many, t) !== expect)
            ok = false;
    }
    check(ok, 'binary search agrees with a direct computation on 500 lines');
}

// ---------------------------------------------------------------- lyricSeekUs
{
    const lines = [
        {ms: 0, text: 'start'},
        {ms: 6000, text: 'early'},
        {ms: 20000, text: ''},
        {ms: 200000, text: 'late'},
        {ms: 230000, text: 'past end'},
    ];
    equal(lyricSeekUs(lines, 0, 214000000), 0, 'ms 0 returns 0');
    equal(lyricSeekUs(lines, 1, 214000000), 6000000, 'converts ms to microseconds');
    equal(lyricSeekUs(lines, 3, 214000000), 200000000, 'future line converts cleanly');
    equal(lyricSeekUs(lines, 4, 214000000), 214000000, 'clamps timestamp past track length');
    equal(lyricSeekUs(lines, 4, 0), 230000000, 'does not clamp when length is unknown');
    equal(lyricSeekUs(lines, 2, 214000000), null, 'empty gap line is not seekable');
    equal(lyricSeekUs([{ms: -1, text: 'plain'}], 0, 214000000), null, 'plain line is not seekable');
    equal(lyricSeekUs(lines, -1, 214000000), null, 'negative index returns null');
    equal(lyricSeekUs(lines, lines.length, 214000000), null, 'out-of-bounds index returns null');
    equal(lyricSeekUs(lines, 1.5, 214000000), null, 'non-integer index returns null');
    equal(lyricSeekUs(null, 0, 214000000), null, 'null lines returns null');
    equal(lyricSeekUs([{ms: 1234.5, text: 'frac'}], 0, 0), 1234500, 'rounds fractional ms to integer us');
}

// ---------------------------------------------------------------- trackQuery, searchQuery, buildQuery
equal(trackQuery({title: ' Song ', artist: 'Band', album: 'Record', lengthUs: 200_400_000}),
    {track_name: 'Song', artist_name: 'Band', album_name: 'Record', duration: 200}, 'full query, rounded seconds');
equal(trackQuery({title: 'Song', artist: 'Band', lengthUs: 200_600_000}).duration, 201, 'rounds up');
equal(trackQuery({title: 'Song', artist: 'Band'}), {track_name: 'Song', artist_name: 'Band'}, 'optional fields omitted');
for (const len of [0, -5, NaN, null, undefined, 'x', 400_000])
    equal('duration' in trackQuery({title: 'S', artist: 'B', lengthUs: len}), false,
        `duration omitted for ${String(len)}`);
equal(trackQuery({title: 'S', artist: 'B', lengthUs: 600_000}).duration, 1, 'sub-second but rounds to one');
equal(trackQuery({title: 'S', artist: 'B', album: '   '}), {track_name: 'S', artist_name: 'B'}, 'blank album omitted');
equal(trackQuery({title: 'S', artist: ['A', ' B ', '', 3]}).artist_name, 'A, B', 'artist array joined');
equal(trackQuery({title: 'S', artist: []}), null, 'empty artist array');
equal(trackQuery({title: '', artist: 'B'}), null, 'no title');
equal(trackQuery({title: '  ', artist: 'B'}), null, 'blank title');
equal(trackQuery({title: 'S', artist: ''}), null, 'no artist');
equal(trackQuery({title: 5, artist: 'B'}), null, 'non-string title');
equal(trackQuery({}), null, 'empty object');
equal(trackQuery(), null, 'no argument');
{
    const q = trackQuery({title: 'x'.repeat(500), artist: 'y'.repeat(500), album: 'z'.repeat(500)});
    equal([q.track_name.length, q.artist_name.length, q.album_name.length], [200, 200, 200], 'fields clipped to 200');
    equal(Object.keys(trackQuery({title: 'S', artist: 'B', album: 'A', lengthUs: 1e8, extra: 1, url: 'x'})),
        ['track_name', 'artist_name', 'album_name', 'duration'], 'only the allowed fields');
}
equal(searchQuery({title: 'S', artist: 'B', album: 'A', lengthUs: 1e8}), {track_name: 'S', artist_name: 'B'},
    'search has title and artist only');
equal(searchQuery({title: 'S', artist: ['B', 'C']}).artist_name, 'B, C', 'search joins artists');
equal(searchQuery({title: 'S'}), null, 'search without artist');
equal(searchQuery(), null, 'search without argument');
equal(buildQuery({track_name: 'A & B', artist_name: '\u00dc\u00ef', duration: 5}),
    'track_name=A%20%26%20B&artist_name=%C3%9C%C3%AF&duration=5', 'query string is encoded');

// ---------------------------------------------------------------- cleanTitle
for (const [input, want] of [
    ['Song - Remastered 2011', 'Song'],
    ['Song - 2011 Remaster', 'Song'],
    ['Song - Remastered', 'Song'],
    ['Song (Remastered)', 'Song'],
    ['Song (Remastered 2011)', 'Song'],
    ['Song [2011 Remaster]', 'Song'],
    ['Song - Live', 'Song'],
    ['Song - Live at Wembley', 'Song'],
    ['Song (Live)', 'Song'],
    ['Song (feat. Someone)', 'Song'],
    ['Song (ft. Someone Else)', 'Song'],
    ['Song [feat. X]', 'Song'],
    ['Song [Explicit]', 'Song'],
    ['Song - Radio Edit', 'Song'],
    ['Song - Single Version', 'Song'],
    ['Song (Remastered) [Explicit]', 'Song'],
    ['Song - Remastered 2011 (feat. X)', 'Song'],
    ['  Song  ', 'Song'],
    ['Plain Title', 'Plain Title'],
    ['Song (Part 2)', 'Song (Part 2)'],
    ['Live and Let Die', 'Live and Let Die'],
    ['Remastered', 'Remastered'],
    ['(Live)', '(Live)'],
    ['A - B', 'A - B'],
    ['Song - Live Forever', 'Song - Live Forever'],
])
    equal(cleanTitle(input), want, `cleanTitle(${JSON.stringify(input)})`);
equal(cleanTitle(''), '', 'cleanTitle of empty');
equal(cleanTitle(null), '', 'cleanTitle of null');

// ---------------------------------------------------------------- pickResult
{
    const synced = {id: 1, duration: 200, syncedLyrics: '[00:01.00]a', plainLyrics: 'a'};
    const plain = {id: 2, duration: 200, syncedLyrics: null, plainLyrics: 'a'};
    const farSynced = {id: 3, duration: 260, syncedLyrics: '[00:01.00]a', plainLyrics: 'a'};
    const nothing = {id: 4, duration: 200, syncedLyrics: '', plainLyrics: null};
    const inst = {id: 5, duration: 200, instrumental: true};
    const us = 200_000_000;
    equal(pickResult([plain, synced], us)?.id, 1, 'synced beats plain at the same length');
    equal(pickResult([farSynced, plain], us)?.id, 2, 'a close length beats a far one');
    equal(pickResult([farSynced, plain], 0)?.id, 3, 'without a length, synced wins');
    equal(pickResult([{...plain, id: 6, duration: 203}], us)?.id, 6, 'three seconds still counts');
    equal(pickResult([{...synced, id: 7, duration: 204}, {...plain, id: 8, duration: 197}], us)?.id, 8,
        'four seconds does not count');
    equal(pickResult([nothing, plain], us)?.id, 2, 'records without lyrics are skipped');
    equal(pickResult([nothing], us), null, 'only empty records');
    equal(pickResult([nothing, inst], us)?.id, 5, 'an instrumental record is a result');
    equal(pickResult([inst, plain], us)?.id, 2, 'lyrics beat an instrumental flag');
    equal(pickResult([synced, {...synced, id: 9}], us)?.id, 1, 'ties keep the first');
    equal(pickResult([null, 5, 'x', [], undefined, plain], us)?.id, 2, 'non-objects ignored');
    equal(pickResult([], us), null, 'empty array');
    equal(pickResult(null, us), null, 'null');
    equal(pickResult({}, us), null, 'not an array');
    equal(pickResult([{...synced, duration: '200'}], us)?.id, 1, 'a non-numeric duration is not a match but still a result');
}

// ---------------------------------------------------------------- parseLrclibItem
equal(parseLrclibItem({instrumental: true, syncedLyrics: '[00:01.00]a'}), {kind: 'instrumental', lines: []},
    'instrumental wins');
equal(parseLrclibItem({instrumental: false, syncedLyrics: '[00:01.00]a', plainLyrics: 'a'}),
    {kind: 'synced', lines: [{ms: 1000, text: 'a'}]}, 'synced preferred');
equal(parseLrclibItem({syncedLyrics: null, plainLyrics: 'x\ny'}),
    {kind: 'plain', lines: [{ms: -1, text: 'x'}, {ms: -1, text: 'y'}]}, 'plain fallback');
equal(parseLrclibItem({syncedLyrics: '', plainLyrics: 'x'}).kind, 'plain', 'empty synced falls back');
equal(parseLrclibItem({syncedLyrics: '[ar:X]', plainLyrics: 'x'}).kind, 'plain', 'metadata-only synced falls back');
equal(parseLrclibItem({syncedLyrics: 'no stamps\nhere'}).kind, 'plain', 'unstamped synced text is plain');
equal(parseLrclibItem({syncedLyrics: '  ', plainLyrics: ''}), {kind: 'none', lines: []}, 'blank is none');
equal(parseLrclibItem({syncedLyrics: 5, plainLyrics: {}}), {kind: 'none', lines: []}, 'wrong types are none');
equal(parseLrclibItem({}), {kind: 'none', lines: []}, 'empty record');
for (const bad of [null, undefined, 'x', 3, []])
    equal(parseLrclibItem(bad), {kind: 'none', lines: []}, `parseLrclibItem(${JSON.stringify(bad)})`);

// ---------------------------------------------------------------- trackKey
{
    const base = {title: 'Song', artist: 'Band', album: 'Rec', lengthUs: 200_000_000};
    equal(trackKey(base), trackKey({...base}), 'stable');
    equal(trackKey(base), trackKey({...base, title: ' SONG ', artist: 'band'}), 'case and padding ignored');
    equal(trackKey(base), trackKey({...base, lengthUs: 200_400_000}), 'same whole second');
    equal(trackKey(base), trackKey({...base, lengthUs: 0}), 'a length that is not known yet keeps the key');
    equal(trackKey(base), trackKey({...base, artist: ['Band']}), 'artist array of one');
    check(trackKey(base) !== trackKey({...base, title: 'Other'}), 'title differs');
    check(trackKey(base) !== trackKey({...base, artist: 'Other'}), 'artist differs');
    check(trackKey(base) !== trackKey({...base, album: 'Other'}), 'album differs');
    equal(trackKey(base), trackKey({...base, lengthUs: 201_000_000}), 'the length is not part of the key');
    check(trackKey({title: 'a', artist: 'bc'}) !== trackKey({title: 'ab', artist: 'c'}), 'fields cannot run together');
    equal(trackKey({title: '', artist: 'B'}), '', 'no key without a title');
    equal(trackKey(), '', 'no key without a track');
}

// ---------------------------------------------------------------- urlLogic
check(isAllowedUrl('https://lrclib.net/api/get?x=1', ['https://lrclib.net']), 'allowed origin');
check(!isAllowedUrl('https://lrclib.net/api/get', []), 'empty allowlist blocks everything');
check(!isAllowedUrl('https://lrclib.net/api/get'), 'no allowlist blocks everything');
check(!isAllowedUrl('http://lrclib.net/api/get', ['https://lrclib.net']), 'scheme must match');
check(!isAllowedUrl('https://lrclib.net.evil.example/', ['https://lrclib.net']), 'lookalike host');

finish('lyricsLogic');
