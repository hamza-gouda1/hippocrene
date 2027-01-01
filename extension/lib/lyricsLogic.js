// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

export const LRCLIB_ORIGIN = 'https://lrclib.net';
export const MAX_LYRICS_BYTES = 256 * 1024;
export const MAX_LINES = 500;
export const MAX_LINE_CHARS = 300;

const MAX_FIELD_CHARS = 200;
// A file may stamp one line many times. This bounds the work before the sort.
const MAX_RAW_ENTRIES = MAX_LINES * 4;
// How far a search hit's length may differ from the track's and still count.
const DURATION_SLACK_S = 3;

const META_TAGS = new Set(['ar', 'ti', 'al', 'au', 'by', 'length', 're', 've', 'id', 'offset']);
const TIME_RE = /^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/;
const TAG_RE = /^\s*\[([^\]]*)\]/;
const WORD_STAMP_RE = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

function _clip(text, max) {
    if (text.length <= max)
        return text;
    let out = text.slice(0, max);
    // Do not cut an emoji or other astral character in half.
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xd800 && last <= 0xdbff)
        out = out.slice(0, -1);
    return out;
}

function _stampMs(tag) {
    const m = TIME_RE.exec(tag.trim());
    if (!m)
        return -1;
    const sec = Number(m[2]);
    if (sec > 59)
        return -1;
    let frac = 0;
    if (m[3] !== undefined) {
        // One digit is tenths, two are hundredths, three are milliseconds.
        frac = Number(m[3]) * (m[3].length === 1 ? 100 : m[3].length === 2 ? 10 : 1);
    }
    return (Number(m[1]) * 60 + sec) * 1000 + frac;
}

function _metaName(tag) {
    const m = /^([A-Za-z]+)\s*:/.exec(tag);
    if (!m)
        return '';
    const name = m[1].toLowerCase();
    return META_TAGS.has(name) ? name : '';
}

function _cleanText(text, hadWordStamps) {
    let out = text.replace(WORD_STAMP_RE, '');
    if (hadWordStamps || out !== text)
        out = out.replace(/\s{2,}/g, ' ');
    return _clip(out.trim(), MAX_LINE_CHARS);
}

/**
 * Parses LRC text, or plain lyrics when it holds no time stamps. A positive
 * [offset:] makes the lyrics appear that much earlier, as in the LRC format.
 * Empty stamped lines stay as '' because they are the breaks between verses.
 */
export function parseLrc(text) {
    if (typeof text !== 'string' || !text)
        return {lines: [], synced: false};
    const source = _clip(text, MAX_LYRICS_BYTES).replace(/^﻿/, '');

    let offset = 0;
    let stampedSeen = false;
    const stamped = [];
    const plain = [];

    for (const raw of source.split(/\r\n|\r|\n/)) {
        const times = [];
        let rest = raw;
        let metaOnly = false;
        for (;;) {
            const m = TAG_RE.exec(rest);
            if (!m)
                break;
            const ms = _stampMs(m[1]);
            if (ms >= 0) {
                times.push(ms);
            } else {
                const meta = _metaName(m[1]);
                if (!meta)
                    break;
                if (meta === 'offset') {
                    const n = Number.parseInt(m[1].slice(m[1].indexOf(':') + 1), 10);
                    if (Number.isFinite(n))
                        offset = n;
                }
                metaOnly = true;
            }
            rest = rest.slice(m[0].length);
        }

        if (times.length > 0) {
            stampedSeen = true;
            if (stamped.length < MAX_RAW_ENTRIES) {
                const body = _cleanText(rest, true);
                for (const ms of times) {
                    if (stamped.length >= MAX_RAW_ENTRIES)
                        break;
                    stamped.push({ms, text: body, i: stamped.length});
                }
            }
        } else if (!metaOnly || rest.trim() !== '') {
            if (plain.length < MAX_RAW_ENTRIES)
                plain.push({ms: -1, text: _cleanText(rest, false)});
        }
    }

    if (stampedSeen) {
        for (const l of stamped)
            l.ms = Math.max(0, l.ms - offset);
        stamped.sort((a, b) => a.ms - b.ms || a.i - b.i);
        return {
            lines: stamped.slice(0, MAX_LINES).map(({ms, text: t}) => ({ms, text: t})),
            synced: true,
        };
    }

    while (plain.length && plain[0].text === '')
        plain.shift();
    while (plain.length && plain[plain.length - 1].text === '')
        plain.pop();
    return {lines: plain.slice(0, MAX_LINES), synced: false};
}

/** Index of the last line with `ms <= ms`, or -1. Plain lines never match. */
export function lineIndexAt(lines, ms) {
    if (!Array.isArray(lines) || lines.length === 0 || !(lines[0].ms >= 0) || !(ms >= 0))
        return -1;
    let lo = 0;
    let hi = lines.length - 1;
    let found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid].ms <= ms) {
            found = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return found;
}

/** Target playback position in microseconds for a synced lyric line, or null if not seekable. */
export function lyricSeekUs(lines, index, lengthUs = 0) {
    if (!Array.isArray(lines) || !Number.isInteger(index) || index < 0 || index >= lines.length)
        return null;
    const line = lines[index];
    if (!line || typeof line.text !== 'string' || !line.text ||
        typeof line.ms !== 'number' || !Number.isFinite(line.ms) || line.ms < 0)
        return null;
    const us = Math.round(line.ms * 1000);
    return Number.isFinite(lengthUs) && lengthUs > 0 ? Math.min(us, lengthUs) : us;
}

function _field(value) {
    return typeof value === 'string' ? _clip(value.trim(), MAX_FIELD_CHARS) : '';
}

function _artistField(artist) {
    if (Array.isArray(artist)) {
        return _field(artist
            .filter(a => typeof a === 'string' && a.trim())
            .map(a => a.trim())
            .join(', '));
    }
    return _field(artist);
}

function _durationSeconds(lengthUs) {
    const sec = Math.round(Number(lengthUs) / 1e6);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
}

/** Fields for LRCLIB's /api/get, or null without a title and an artist. */
export function trackQuery({title, artist, album, lengthUs} = {}) {
    const track_name = _field(title);
    const artist_name = _artistField(artist);
    if (!track_name || !artist_name)
        return null;
    const query = {track_name, artist_name};
    const album_name = _field(album);
    if (album_name)
        query.album_name = album_name;
    const duration = _durationSeconds(lengthUs);
    if (duration)
        query.duration = duration;
    return query;
}

/** Fields for /api/search. Only the title and artist leave the machine. */
export function searchQuery({title, artist} = {}) {
    const track_name = _field(title);
    const artist_name = _artistField(artist);
    if (!track_name || !artist_name)
        return null;
    return {track_name, artist_name};
}

/** `a=b&c=d` from the fields of trackQuery or searchQuery. */
export function buildQuery(fields) {
    return Object.entries(fields)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
}

const _VERSION_WORDS =
    '(?:remaster(?:ed)?(?:\\s+(?:version|\\d{4}))?|\\d{4}\\s+remaster(?:ed)?(?:\\s+version)?|' +
    'explicit|clean|live(?:\\s+(?:at|from|in)\\s[^)\\]]*)?|radio\\s+edit|single\\s+version|' +
    'album\\s+version|mono|stereo)';
const _DECORATIONS = [
    new RegExp(`\\s*[(\\[]\\s*${_VERSION_WORDS}\\s*[)\\]]`, 'gi'),
    /\s*[([]\s*(?:feat\.?|ft\.?|featuring)\s[^)\]]*[)\]]/gi,
    new RegExp(`\\s+-\\s+${_VERSION_WORDS}\\s*$`, 'i'),
];

/** Strips remaster, live, feature and similar tags. Returns the original if nothing is left. */
export function cleanTitle(title) {
    if (typeof title !== 'string')
        return '';
    let out = title.trim();
    for (let pass = 0; pass < 3; pass++) {
        const before = out;
        for (const re of _DECORATIONS)
            out = out.replace(re, '').trim();
        if (out === before)
            break;
    }
    return out || title.trim();
}

function _hasText(v) {
    return typeof v === 'string' && v.trim() !== '';
}

/** The best of an /api/search array: length within 3 s, then synced, then plain. */
export function pickResult(items, lengthUs) {
    if (!Array.isArray(items))
        return null;
    const want = _durationSeconds(lengthUs);
    let best = null;
    let bestScore = -1;
    for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        const synced = _hasText(item.syncedLyrics);
        const plain = _hasText(item.plainLyrics);
        if (!synced && !plain && item.instrumental !== true)
            continue;
        const close = want > 0 && typeof item.duration === 'number' &&
            Math.abs(item.duration - want) <= DURATION_SLACK_S;
        const score = (close ? 4 : 0) + (synced ? 2 : 0) + (plain ? 1 : 0);
        if (score > bestScore) {
            best = item;
            bestScore = score;
        }
    }
    return best;
}

/** `{kind: 'synced'|'plain'|'instrumental'|'none', lines}` from one LRCLIB record. */
export function parseLrclibItem(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
        return {kind: 'none', lines: []};
    if (item.instrumental === true)
        return {kind: 'instrumental', lines: []};
    for (const text of [item.syncedLyrics, item.plainLyrics]) {
        if (!_hasText(text))
            continue;
        const parsed = parseLrc(text);
        if (parsed.lines.length > 0)
            return {kind: parsed.synced ? 'synced' : 'plain', lines: parsed.lines};
    }
    return {kind: 'none', lines: []};
}

/** A stable cache key, or '' when the track cannot be looked up. */
export function trackKey({title, artist, album, lengthUs} = {}) {
    const q = trackQuery({title, artist, album, lengthUs});
    if (!q)
        return '';
    // The length is left out: players often publish it after the title, and
    // the same song should not be looked up twice.
    return [q.track_name, q.artist_name, q.album_name ?? '']
        .map(v => String(v).toLowerCase())
        .join('\u001f');
}
