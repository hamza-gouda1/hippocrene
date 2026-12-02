// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure parsing of MPRIS values. Players send missing, mistyped or huge data,
// so nothing here throws.

export const NO_TRACK = '/org/mpris/MediaPlayer2/TrackList/NoTrack';
export const MAX_TEXT = 512;
export const MAX_URL = 8192;
export const LOOP_MODES = ['None', 'Track', 'Playlist'];
export const STATUSES = ['Playing', 'Paused', 'Stopped'];

export function isObjectPath(value) {
    return typeof value === 'string' &&
        /^\/([A-Za-z0-9_]+(\/[A-Za-z0-9_]+)*)?$/.test(value);
}

export function parseRate(value) {
    const v = _plain(value);
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)
        return 1;
    return Math.min(Math.max(v, 0.0625), 16);
}

function _plain(value) {
    if (value !== null && typeof value === 'object' &&
        typeof value.deepUnpack === 'function') {
        try {
            return value.deepUnpack();
        } catch (e) {
            return undefined;
        }
    }
    return value;
}

export function truncate(text, max = MAX_TEXT) {
    if (typeof text !== 'string')
        return '';
    if (text.length <= max)
        return text;
    // Iterating by code point never cuts a surrogate pair in half.
    let out = '';
    let count = 0;
    for (const ch of text) {
        if (count === max)
            break;
        out += ch;
        count++;
    }
    return out;
}

function _text(value) {
    const v = _plain(value);
    return typeof v === 'string' ? truncate(v) : '';
}

function _url(value) {
    const v = _plain(value);
    return typeof v === 'string' && v.length <= MAX_URL ? v : '';
}

function _artist(value) {
    const v = _plain(value);
    if (typeof v === 'string')
        return truncate(v);
    if (!Array.isArray(v))
        return '';
    const names = [];
    let len = 0;
    for (const item of v) {
        const name = _plain(item);
        if (typeof name === 'string' && name !== '') {
            names.push(name);
            len += name.length + 2;
            if (len > MAX_TEXT * 2)
                break;
        }
    }
    return truncate(names.join(', '));
}

function _trackId(value) {
    const v = _plain(value);
    if (typeof v !== 'string' || v === '' || v === NO_TRACK)
        return '';
    return truncate(v);
}

export function parseLength(value) {
    let v = _plain(value);
    if (typeof v === 'bigint') {
        if (v <= 0n)
            return 0;
        return v > BigInt(Number.MAX_SAFE_INTEGER)
            ? Number.MAX_SAFE_INTEGER : Number(v);
    }
    if (typeof v === 'string')
        v = /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)
        return 0;
    return Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER);
}

export function parseMetadata(dict) {
    const d = dict !== null && typeof dict === 'object' ? dict : {};
    return {
        trackId: _trackId(d['mpris:trackid']),
        title: _text(d['xesam:title']),
        artist: _artist(d['xesam:artist']),
        album: _text(d['xesam:album']),
        artUrl: _url(d['mpris:artUrl']),
        url: _url(d['xesam:url']),
        lengthUs: parseLength(d['mpris:length']),
    };
}

export function parseStatus(value) {
    const v = _plain(value);
    return STATUSES.includes(v) ? v : 'Stopped';
}

export function parseShuffle(value) {
    const v = _plain(value);
    return typeof v === 'boolean' ? v : null;
}

export function parseLoop(value) {
    const v = _plain(value);
    return LOOP_MODES.includes(v) ? v : null;
}

export function parseVolume(value) {
    const v = _plain(value);
    if (typeof v !== 'number' || !Number.isFinite(v))
        return null;
    return Math.min(Math.max(v, 0), 1);
}

// MPRIS says every Can* property is false when CanControl is false.
export function parseCan(player, root) {
    const p = player !== null && typeof player === 'object' ? player : {};
    const r = root !== null && typeof root === 'object' ? root : {};
    const flag = v => _plain(v) === true;
    const control = flag(p.CanControl);
    return {
        play: control && flag(p.CanPlay),
        pause: control && flag(p.CanPause),
        next: control && flag(p.CanGoNext),
        previous: control && flag(p.CanGoPrevious),
        seek: control && flag(p.CanSeek),
        raise: flag(r.CanRaise),
        control,
    };
}

export function parseRoot(root) {
    const r = root !== null && typeof root === 'object' ? root : {};
    return {
        identity: _text(r.Identity),
        desktopEntry: _text(r.DesktopEntry),
    };
}

// Null when the position cannot be sent safely. Without a known length there
// is no upper bound to clamp to.
export function clampPosition(positionUs, lengthUs) {
    if (typeof positionUs !== 'number' || !Number.isFinite(positionUs))
        return null;
    let pos = Math.max(0, Math.trunc(positionUs));
    if (lengthUs > 0)
        pos = Math.min(pos, lengthUs);
    return Math.min(pos, Number.MAX_SAFE_INTEGER);
}

export function parsePosition(value) {
    const v = _plain(value);
    if (typeof v === 'bigint') {
        if (v < 0n)
            return null;
        return v > BigInt(Number.MAX_SAFE_INTEGER)
            ? Number.MAX_SAFE_INTEGER : Number(v);
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
        return null;
    return Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER);
}

export function isIgnoredBusName(name) {
    return name === 'org.mpris.MediaPlayer2.playerctld';
}
