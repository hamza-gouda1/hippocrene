// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure and deterministic: the same inputs always give the same entries in the
// same order, with keys that stay the same across restarts.

function _id(value) {
    if (typeof value !== 'string')
        return '';
    return value.trim().toLowerCase().replace(/\.desktop$/, '');
}

function _name(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function _streamKey(stream) {
    const appId = _id(stream.appId);
    if (appId)
        return `stream:app:${appId}`;
    const name = _name(stream.name);
    if (name)
        return `stream:name:${name}`;
    return `stream:id:${stream.id}`;
}

// Browsers add a varying suffix to their bus names, so only desktop entry and
// identity are compared. A stream that fits several players is not guessed.
function _matches(stream, players) {
    const appId = _id(stream.appId);
    if (appId) {
        const byId = players.filter(p => _id(p.desktopEntry) === appId);
        if (byId.length > 0)
            return byId;
    }
    const name = _name(stream.name);
    if (name)
        return players.filter(p => _name(p.identity) === name);
    return [];
}

function _audible(stream) {
    return stream.muted !== true && Number.isFinite(stream.volume) &&
        stream.volume > 0;
}

export function mergeSources(players, streams, outputRunning = false) {
    const playerList = Array.isArray(players) ? players : [];
    const streamList = Array.isArray(streams) ? streams : [];

    const entries = playerList.map(player => ({
        key: `media:${player.id}`,
        name: player.identity || player.desktopEntry || player.id,
        appId: player.desktopEntry || '',
        kind: 'media',
        playerId: player.id,
        streamIds: [],
        playing: player.status === 'Playing',
    }));
    const byPlayer = new Map(playerList.map((p, i) => [p, entries[i]]));

    const standalone = new Map();
    for (const stream of streamList) {
        const matches = _matches(stream, playerList);
        if (matches.length === 1) {
            const entry = byPlayer.get(matches[0]);
            entry.streamIds.push(stream.id);
            continue;
        }

        const key = _streamKey(stream);
        let entry = standalone.get(key);
        if (!entry) {
            entry = {
                key,
                name: stream.name || stream.appId || '',
                appId: stream.appId || '',
                kind: 'stream',
                playerId: null,
                streamIds: [],
                playing: false,
            };
            standalone.set(key, entry);
        }
        entry.streamIds.push(stream.id);
        if (_audible(stream))
            entry.audible = true;
    }

    // Gvc cannot say which application stream makes sound, only whether the
    // output is running. So a stream is credited with it only when nothing
    // else could be the source: no media entry is playing and the stream is
    // not muted or silent.
    const mediaPlaying = entries.some(e => e.playing);
    const streamEntries = [...standalone.values()].map(({audible, ...entry}) => ({
        ...entry,
        playing: outputRunning === true && !mediaPlaying && audible === true,
    }));

    return [...entries, ...streamEntries];
}

export function pickActive(entries, previousKey) {
    const list = Array.isArray(entries) ? entries : [];
    const previous = previousKey == null
        ? null
        : list.find(e => e.key === previousKey) ?? null;

    if (previous?.playing)
        return previous;
    const playing = list.find(e => e.kind === 'media' && e.playing);
    if (playing)
        return playing;
    const playingStream = list.find(e => e.kind === 'stream' && e.playing);
    if (playingStream)
        return playingStream;
    if (previous)
        return previous;
    return list.find(e => e.kind === 'media') ??
        list.find(e => e.kind === 'stream') ?? null;
}
