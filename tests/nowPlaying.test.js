// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run, loadLib, sleep, waitFor} from './support/kit.js';

import {EventEmitter} from './support/signals.js';

const {NowPlaying} = await loadLib('nowPlaying.js');

const S = 1e6;
const CAN = {play: true, pause: true, next: true, previous: true, seek: true,
    raise: true, control: true};

class FakePlayer extends EventEmitter {
    constructor(id = 'p1') {
        super();
        this.id = id;
        this.status = 'Playing';
        this.track = {trackId: '/t/1', title: 'One', artist: 'Ann', album: '',
            artUrl: 'file:///one.png', url: '', lengthUs: 100 * S};
        this.can = {...CAN};
        this.shuffle = false;
        this.loop = 'None';
        this.calls = [];
        this.positions = [];
    }

    // As in mpris.js: a player that quits drops its listeners at once, while the
    // model only hears about it on a later main-loop turn.
    destroy() {
        this.destroyed = true;
        this.disconnectAll();
    }

    getPosition() {
        this.calls.push(['getPosition']);
        return new Promise(resolve => this.positions.push(resolve));
    }

    setPosition(us) {
        this.calls.push(['setPosition', us]);
        return Promise.resolve(this.setOk ?? true);
    }

    seekBy(us) {
        this.calls.push(['seekBy', us]);
        return Promise.resolve(true);
    }

    playPause() {
        this.calls.push(['playPause']);
        return Promise.resolve(true);
    }

    next() {
        this.calls.push(['next']);
        return Promise.resolve(true);
    }

    previous() {
        this.calls.push(['previous']);
        return Promise.resolve(true);
    }

    raise() {
        this.calls.push(['raise']);
        return Promise.resolve(true);
    }

    setShuffle(v) {
        this.calls.push(['shuffle', v]);
        return Promise.resolve(true);
    }

    setLoop(v) {
        this.calls.push(['loop', v]);
        return Promise.resolve(true);
    }

    update(fn) {
        fn(this);
        this.emit('changed');
    }
}

class FakeSources extends EventEmitter {
    constructor(player) {
        super();
        this.player = player;
        this.active = player ? {key: `media:${player.id}`, name: 'Fake', kind: 'media',
            playerId: player.id, streamIds: [1, 2], playing: true} : null;
    }

    playerFor(entry) {
        return entry?.playerId === this.player?.id ? this.player : null;
    }

    set(player, entry) {
        this.player = player;
        this.active = entry;
        this.emit('changed');
    }
}

class FakeMixer extends EventEmitter {
    constructor() {
        super();
        this.streams = [
            {id: 1, name: 'a', appId: '', iconName: '', volume: 0.6, muted: false},
            {id: 2, name: 'a', appId: '', iconName: '', volume: 0.3, muted: false},
        ];
        this.volumes = [];
        this.mutes = [];
    }

    setVolume(id, v) {
        this.volumes.push([id, v]);
        const s = this.streams.find(x => x.id === id);
        if (s)
            s.volume = v;
        return true;
    }

    setMuted(id, m) {
        this.mutes.push([id, m]);
        const s = this.streams.find(x => x.id === id);
        if (s)
            s.muted = m;
        return true;
    }
}

class FakeArtwork {
    constructor() {
        this.loads = [];
    }

    load(url, size) {
        return new Promise(resolve =>
            this.loads.push({url, size, resolve}));
    }
}

const pix = name => ({pixbuf: {name}, palette: [[1, 0, 0], [0, 0, 0], [0, 1, 0]]});

function make({player = new FakePlayer(), clock = {t: 1000 * S}, artRetryMs,
    network} = {}) {
    const sources = new FakeSources(player);
    const mixer = new FakeMixer();
    const artwork = new FakeArtwork();
    const model = new NowPlaying({sources, mixer, artwork, coverSize: 296,
        now: () => clock.t, artRetryMs, network});
    return {player, sources, mixer, artwork, model, clock};
}

const settle = () => sleep(15);

test('reports the active entry and falls back to the app name', async () => {
    const {model, player} = make();
    eq(model.title, 'One');
    eq(model.subtitle, 'Ann');
    eq(model.lengthUs, 100 * S);
    assert(model.playing);
    player.update(p => {
        p.track = {...p.track, title: ''};
    });
    eq(model.title, 'Fake');
    model.destroy();
});

test('nothing active gives safe values', () => {
    const {model, sources} = make({player: null});
    sources.active = null;
    eq(model.entry, null);
    eq(model.title, '');
    eq(model.volume, null);
    eq(model.muted, false);
    for (const k of Object.keys(model.can))
        eq(model.can[k], false, k);
    model.togglePlay();
    model.next();
    model.previous();
    model.seekTo(5);
    model.seekBy(5);
    model.setVolume(0.5);
    model.toggleMute();
    model.toggleShuffle();
    model.cycleLoop();
    model.raise();
    eq(model.position(), 0);
    model.destroy();
});

test('position clock follows play, pause and replies', async () => {
    const {model, player, clock} = make();
    eq(player.positions.length, 1, 'asked once at construction');
    player.positions[0](30 * S);
    await settle();
    clock.t += 5 * S;
    eq(model.position(), 35 * S);
    player.update(p => {
        p.status = 'Paused';
    });
    eq(player.positions.length, 2, 'asked again when paused');
    player.positions[1](35 * S);
    await settle();
    clock.t += 10 * S;
    eq(model.position(), 35 * S);
    model.destroy();
});

test('a position reply that arrives after another change is ignored', async () => {
    const {model, player, clock} = make();
    player.positions[0](10 * S);
    await settle();
    model.refreshPosition();
    player.update(p => {
        p.status = 'Paused';
    });
    eq(player.positions.length, 3);
    player.positions[1](99 * S);
    await settle();
    assert(model.position() < 99 * S, 'stale reply after play/pause');
    player.positions[2](12 * S);
    await settle();
    eq(model.position(), 12 * S);

    model.refreshPosition();
    model.seekTo(50 * S);
    player.positions[3](1 * S);
    await settle();
    eq(model.position(), 50 * S, 'stale reply after seek');
    clock.t += 1;
    model.destroy();
});

test('track change resets the clock and asks for the position', async () => {
    const {model, player, clock} = make();
    player.positions[0](40 * S);
    await settle();
    clock.t += 2 * S;
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2'};
    });
    eq(model.position(), 0);
    eq(player.positions.length, 2);
    // Reply to the old track's request is stale.
    player.positions[0](77 * S);
    await settle();
    eq(model.position(), 0);
    model.destroy();
});

test('Seeked from the player sets the clock', async () => {
    const {model, player, clock} = make();
    let seen = null;
    model.connect('seeked', (o, us) => {
        seen = us;
    });
    player.emit('seeked', 60 * S);
    eq(model.position(), 60 * S);
    eq(seen, 60 * S);
    clock.t += S;
    eq(model.position(), 61 * S);
    player.emit('seeked', NaN);
    eq(model.position(), 61 * S, 'junk ignored');
    model.destroy();
});

test('seeking is limited, optimistic and refused when unsupported', async () => {
    const {model, player} = make();
    model.seekTo(500 * S);
    eq(model.position(), 100 * S);
    eq(player.calls.filter(c => c[0] === 'setPosition').at(-1)[1], 100 * S);
    model.seekTo(-5);
    eq(model.position(), 0);
    model.seekBy(8 * S);
    eq(model.position(), 8 * S);
    eq(player.calls.at(-1), ['seekBy', 8 * S]);
    const acts = () => player.calls.filter(c => c[0] !== 'getPosition').length;
    const n = acts();
    player.update(p => {
        p.can = {...p.can, seek: false};
    });
    model.seekTo(5 * S);
    model.seekBy(5 * S);
    eq(acts(), n);
    model.destroy();
});

test('a failed seek asks for the real position', async () => {
    const {model, player} = make();
    player.setOk = false;
    const before = player.positions.length;
    model.seekTo(5 * S);
    await settle();
    eq(player.positions.length, before + 1);
    model.destroy();
});

test('unknown length gives no length', () => {
    const {model, player} = make();
    player.update(p => {
        p.track = {...p.track, lengthUs: 0};
    });
    eq(model.lengthUs, 0);
    model.seekTo(50 * S);
    eq(model.position(), 50 * S);
    model.destroy();
});

test('rate is optional and used when given', async () => {
    const {model, player, clock} = make();
    player.positions[0](0);
    await settle();
    clock.t += 4 * S;
    eq(model.position(), 4 * S);
    player.update(p => {
        p.rate = 2;
    });
    player.positions[1](4 * S);
    await settle();
    clock.t += 3 * S;
    eq(model.position(), 10 * S);
    model.destroy();
});

test('actions respect what the player can do', () => {
    const {model, player} = make();
    model.togglePlay();
    model.next();
    model.previous();
    model.raise();
    model.toggleShuffle();
    model.cycleLoop();
    eq(player.calls.filter(c => c[0] !== 'getPosition'), [
        ['playPause'], ['next'], ['previous'], ['raise'], ['shuffle', true], ['loop', 'Playlist'],
    ]);
    player.update(p => {
        p.can = {...CAN, pause: false, next: false, control: true};
    });
    const n = player.calls.length;
    model.togglePlay();
    model.next();
    eq(player.calls.length, n, 'cannot pause, cannot skip');
    player.update(p => {
        p.can = {...CAN, control: false};
        p.shuffle = null;
    });
    model.togglePlay();
    model.toggleShuffle();
    eq(player.calls.length, n);
    eq(model.shuffle, null);
    model.destroy();
});

test('previous() makes the next track change run backwards', () => {
    const {model, player, clock} = make();
    eq(model.direction, 1);
    model.previous();
    clock.t += S;
    player.update(p => {
        p.track = {...p.track, trackId: '/t/0'};
    });
    eq(model.direction, -1);
    clock.t += 30 * S;
    player.update(p => {
        p.track = {...p.track, trackId: '/t/9'};
    });
    eq(model.direction, 1);

    model.previous();
    clock.t += S;
    model.next();
    player.update(p => {
        p.track = {...p.track, trackId: '/t/10'};
    });
    eq(model.direction, 1, 'next() clears previous() backward window');
    model.destroy();
});

test('artwork loads once per URL, however often properties change', async () => {
    const {model, player, artwork} = make();
    eq(artwork.loads.length, 1);
    eq([artwork.loads[0].url, artwork.loads[0].size], ['file:///one.png', 296]);
    for (let i = 0; i < 5; i++) {
        player.update(p => {
            p.status = i % 2 ? 'Playing' : 'Paused';
            p.shuffle = i % 2 === 0;
        });
    }
    player.update(p => {
        p.track = {...p.track, title: 'Renamed'};
    });
    eq(artwork.loads.length, 1);
    artwork.loads[0].resolve(pix('one'));
    await settle();
    eq(model.cover.pixbuf.name, 'one');
    player.update(p => {
        p.volume = 0.2;
    });
    eq(artwork.loads.length, 1, 'still once after the cover arrived');
    model.destroy();
});

test('old cover is kept until the new one arrives, a stale one never wins', async () => {
    const {model, player, artwork} = make();
    let covers = 0;
    model.connect('cover-changed', () => covers++);
    artwork.loads[0].resolve(pix('one'));
    await settle();
    eq(covers, 1);
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: 'file:///two.png'};
    });
    eq(model.cover.pixbuf.name, 'one', 'kept while loading');
    player.update(p => {
        p.track = {...p.track, trackId: '/t/3', artUrl: 'file:///three.png'};
    });
    artwork.loads[2].resolve(pix('three'));
    await settle();
    artwork.loads[1].resolve(pix('two'));
    await settle();
    eq(model.cover.pixbuf.name, 'three');
    model.destroy();
});

test('a failed load clears the cover, and is not retried', async () => {
    const {model, player, artwork} = make();
    artwork.loads[0].resolve(pix('one'));
    await settle();
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: 'file:///bad.png'};
    });
    artwork.loads[1].resolve(null);
    await settle();
    eq(model.cover, null);
    player.update(p => {
        p.status = 'Paused';
    });
    eq(artwork.loads.length, 2);
    model.destroy();
});

test('a rejecting or throwing artwork loader is a failed load', async () => {
    const {model, player, artwork} = make();
    artwork.load = () => Promise.reject(new Error('x'));
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: 'file:///x.png'};
    });
    await settle();
    eq(model.cover, null);
    artwork.load = () => {
        throw new Error('y');
    };
    player.update(p => {
        p.track = {...p.track, trackId: '/t/3', artUrl: 'file:///y.png'};
    });
    await settle();
    eq(model.cover, null);
    model.destroy();
});

test('a track without artwork clears the cover at once', async () => {
    const {model, player, artwork} = make();
    artwork.loads[0].resolve(pix('one'));
    await settle();
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: ''};
    });
    eq(model.cover, null);
    model.destroy();
});

test('switching to a source with no artwork clears and ignores the late cover', async () => {
    const {model, player, artwork, sources} = make();
    sources.set(null, {key: 'stream:app:x', name: 'X', kind: 'stream',
        playerId: null, streamIds: [1], playing: false});
    eq(model.cover, null);
    artwork.loads[0].resolve(pix('late'));
    await settle();
    eq(model.cover, null);
    eq(model.player, null);
    assert(!model.can.play);
    sources.set(player, {key: 'media:p1', name: 'Fake', kind: 'media',
        playerId: 'p1', streamIds: [1, 2], playing: true});
    eq(artwork.loads.length, 2, 'loaded again for the returning source');
    model.destroy();
});

test('volume applies to every stream, first one is shown', () => {
    const {model, mixer} = make();
    eq(model.volume, 0.6);
    model.setVolume(0.8);
    eq(mixer.volumes, [[1, 0.8], [2, 0.8]]);
    model.destroy();
});

test('volume is null with no stream', () => {
    const {model, sources} = make();
    sources.set(sources.player, {...sources.active, streamIds: []});
    eq(model.volume, null);
    eq(model.can.volume, false);
    model.setVolume(0.5);
    model.toggleMute();
    model.destroy();
});

test('dragging pushes at most 30 times per second and ends on the final value', async () => {
    const {model, mixer} = make({clock: new Proxy({}, {
        get: () => Date.now() * 1000,
    })});
    const start = Date.now();
    let value = 0;
    while (Date.now() - start < 300) {
        value = (value + 0.013) % 1;
        model.setVolume(value);
        await sleep(2);
    }
    const final = 0.42;
    model.setVolume(final);
    eq(model.volume, final, 'shows the target while a push is pending');
    await waitFor(() => !model._throttle.pending, 500, 'last push');
    const calls = mixer.volumes.filter(v => v[0] === 1);
    assert(calls.length <= 11, `${calls.length} pushes in 300 ms`);
    assert(calls.length >= 3, 'some pushes happened');
    eq(calls.at(-1)[1], final);
    eq(mixer.volumes.filter(v => v[0] === 2).at(-1)[1], final);
    model.destroy();
});

test('the held value is sent when the model ends', async () => {
    const clock = new Proxy({}, {get: () => Date.now() * 1000});
    const {model, mixer} = make({clock});
    model.setVolume(0.1);
    model.setVolume(0.9);
    model.destroy();
    eq(mixer.volumes.at(-1), [2, 0.9]);
    await sleep(60);
    eq(mixer.volumes.filter(v => v[1] === 0.9).length, 2, 'not sent twice');
});

test('the held value goes to the old app when the source changes', async () => {
    const clock = new Proxy({}, {get: () => Date.now() * 1000});
    const {model, mixer, sources, player} = make({clock});
    model.setVolume(0.1);
    model.setVolume(0.7);
    sources.set(player, {key: 'stream:app:y', name: 'Y', kind: 'stream',
        playerId: null, streamIds: [9], playing: false});
    eq(mixer.volumes.at(-1), [2, 0.7]);
    model.destroy();
});

test('mute rules', () => {
    const {model, mixer} = make();
    model.toggleMute();
    eq(mixer.mutes, [[1, true], [2, true]]);
    assert(model.muted);
    model.setVolume(0);
    eq(mixer.mutes.length, 2, 'volume 0 does not unmute');
    model.setVolume(0.5);
    eq(mixer.mutes.slice(2), [[1, false], [2, false]], 'moving above 0 unmutes');
    assert(!model.muted);
    const n = mixer.mutes.length;
    model.setVolume(0.6);
    eq(mixer.mutes.length, n, 'no needless unmute');
    model.toggleMute();
    model.toggleMute();
    eq(mixer.mutes.slice(n).map(m => m[1]), [true, true, false, false]);
    model.destroy();
});

test('an app that is muted is not unmuted by a lower volume', () => {
    const {model, mixer} = make();
    model.toggleMute();
    const n = mixer.mutes.length;
    model.setVolume(0);
    eq(mixer.mutes.length, n);
    model.destroy();
});

test('changed is coalesced and only fires on a visible change', async () => {
    const {model, player, mixer} = make();
    await settle();
    let n = 0;
    model.connect('changed', () => n++);
    player.update(p => {
        p.status = 'Paused';
    });
    player.update(p => {
        p.status = 'Playing';
    });
    player.update(p => {
        p.status = 'Paused';
    });
    await settle();
    eq(n, 1);
    mixer.emit('changed');
    await settle();
    eq(n, 1, 'nothing changed');
    mixer.streams[0].volume = 0.1;
    mixer.emit('changed');
    await settle();
    eq(n, 2);
    model.destroy();
});

test('destroy during loads and replies is safe and quiet', async () => {
    const {model, player, artwork, mixer} = make();
    let events = 0;
    model.connect('changed', () => events++);
    model.connect('cover-changed', () => events++);
    model.connect('seeked', () => events++);
    model.setVolume(0.3);
    model.setVolume(0.4);
    model.destroy();
    model.destroy();
    artwork.loads[0].resolve(pix('late'));
    player.positions[0](5 * S);
    await settle();
    eq(events, 0);
    eq(model.cover, null);
    player.update(p => {
        p.status = 'Paused';
    });
    mixer.emit('changed');
    model.setVolume(1);
    model.togglePlay();
    await settle();
    eq(player.calls.filter(c => c[0] === 'playPause').length, 0);
});

test('player signals are released on destroy and on a source switch', () => {
    const {model, player, sources} = make();
    const count = () => [...(player._signals?.values() ?? [])].reduce((a, h) => a + h.size, 0);
    eq(count(), 2);
    sources.set(null, null);
    eq(count(), 0);
    sources.set(player, {key: 'media:p1', name: 'Fake', kind: 'media',
        playerId: 'p1', streamIds: [1], playing: true});
    eq(count(), 2);
    model.destroy();
    eq(count(), 0);
});

test('50 quick source switches stay consistent', async () => {
    const {model, player, sources, artwork} = make();
    const other = new FakePlayer('p2');
    other.track = {...other.track, artUrl: 'file:///other.png'};
    for (let i = 0; i < 50; i++) {
        const p = i % 2 ? player : other;
        sources.set(p, {key: `media:${p.id}`, name: p.id, kind: 'media',
            playerId: p.id, streamIds: [1], playing: true});
    }
    for (const l of artwork.loads)
        l.resolve(pix(l.url));
    await settle();
    eq(model.cover.pixbuf.name, 'file:///one.png');
    eq(model.player, player);
    model.destroy();
});

test('a player that quits while shown is released cleanly', async () => {
    const {model, sources, player} = make();
    player.destroy();
    sources.set(null, null);
    await settle();
    eq(model.entry, null);
    eq(model.player, null);
    model.destroy();
});

test('destroy works after the shown player has quit', () => {
    const {model, player} = make();
    player.destroy();
    model.destroy();
    model.destroy();
    eq(model.entry, null);
    eq(model.position(), 0);
    eq(model.volume, null);
    eq(model.muted, false);
});

test('rate changes emit changed and bad rates fall back cleanly', async () => {
    const {model, player} = make();
    await settle();
    let changes = 0;
    model.connect('changed', () => changes++);
    player.update(p => {
        p.rate = 2;
    });
    await settle();
    eq(changes, 1);
    eq(model.rate, 2);
    player.update(p => {
        p.rate = Infinity;
    });
    await settle();
    eq(model.rate, 1);
    model.destroy();
});

test('rejected player control promises do not trigger unhandled rejections', async () => {
    const {model, player} = make();
    player.playPause = () => Promise.reject(new Error('nope'));
    player.next = () => Promise.reject(new Error('nope'));
    player.previous = () => Promise.reject(new Error('nope'));
    player.setPosition = () => Promise.reject(new Error('nope'));
    player.seekBy = () => Promise.reject(new Error('nope'));
    player.setShuffle = () => Promise.reject(new Error('nope'));
    player.setLoop = () => Promise.reject(new Error('nope'));
    player.raise = () => Promise.reject(new Error('nope'));
    model.togglePlay();
    model.next();
    model.previous();
    model.seekTo(10 * S);
    model.seekBy(5 * S);
    model.toggleShuffle();
    model.cycleLoop();
    model.raise();
    await settle();
    model.destroy();
});

test('partial mute across multiple streams unmutes cleanly on volume increase or toggleMute', () => {
    const {model, mixer} = make();
    mixer.streams[0].muted = true;
    mixer.streams[1].muted = false;
    assert(!model.muted);
    model.setVolume(0.5);
    eq(mixer.mutes, [[1, false]]);
    mixer.streams[0].muted = true;
    mixer.streams[1].muted = false;
    model.toggleMute();
    eq(mixer.mutes.slice(1), [[1, true], [2, true]]);
    model.destroy();
});

test('same-track empty artUrl preserves loaded cover while track change clears it', async () => {
    const {model, player, artwork} = make();
    artwork.loads[0].resolve(pix('one'));
    await settle();
    eq(model.cover?.pixbuf?.name, 'one');
    player.update(p => {
        p.track = {...p.track, artUrl: ''};
    });
    eq(model.cover?.pixbuf?.name, 'one', 'same track missing artUrl keeps loaded cover');
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: ''};
    });
    eq(model.cover, null, 'track change with empty artUrl clears cover');
    model.destroy();
});

test('retryArtwork retries a failed load only after cooldown', async () => {
    const {model, player, artwork, clock} = make({artRetryMs: []});
    artwork.loads[0].resolve(null);
    await settle();
    eq(model.cover, null);
    player.update(p => {
        p.status = 'Paused';
    });
    eq(artwork.loads.length, 1, 'status update does not retry failed load');
    model.retryArtwork();
    eq(artwork.loads.length, 1, 'immediate retry within cooldown is skipped');
    clock.t += 6 * S;
    model.retryArtwork();
    eq(artwork.loads.length, 2, 'retry after cooldown attempts reload');
    artwork.loads[1].resolve(pix('recovered'));
    await settle();
    eq(model.cover?.pixbuf?.name, 'recovered');
    model.destroy();
});

const listeners = emitter => emitter._signals?.get('network-changed')?.size ?? 0;

test('a failed cover is retried on its own and then appears', async () => {
    const {model, artwork} = make({artRetryMs: [20, 40]});
    artwork.loads[0].resolve(null);
    await settle();
    eq(model.cover, null);
    await waitFor(() => artwork.loads.length === 2, 1000, 'automatic retry');
    eq(artwork.loads[1].url, 'file:///one.png', 'same url is retried');
    artwork.loads[1].resolve(pix('back'));
    await settle();
    eq(model.cover?.pixbuf?.name, 'back');
    await sleep(120);
    eq(artwork.loads.length, 2, 'no more loads after success');
    model.destroy();
});

test('automatic retries stop after the last delay', async () => {
    const {model, artwork} = make({artRetryMs: [20, 40]});
    artwork.loads[0].resolve(null);
    await waitFor(() => artwork.loads.length === 2, 1000, 'first retry');
    artwork.loads[1].resolve(null);
    await waitFor(() => artwork.loads.length === 3, 1000, 'second retry');
    artwork.loads[2].resolve(null);
    await sleep(200);
    eq(artwork.loads.length, 3, 'one load and two retries only');
    eq(model.cover, null);
    model.destroy();
});

test('a track change cancels a pending retry and gets a fresh budget', async () => {
    const {model, player, artwork} = make({artRetryMs: [20, 40]});
    artwork.loads[0].resolve(null);
    await waitFor(() => artwork.loads.length === 2, 1000, 'first retry');
    artwork.loads[1].resolve(null);
    await settle();
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: 'file:///two.png'};
    });
    eq(artwork.loads.length, 3, 'new track loads at once');
    eq(artwork.loads[2].url, 'file:///two.png');
    await sleep(120);
    eq(artwork.loads.length, 3, 'old pending retry never fires');
    artwork.loads[2].resolve(null);
    await waitFor(() => artwork.loads.length === 4, 1000, 'new track retry 1');
    artwork.loads[3].resolve(null);
    await waitFor(() => artwork.loads.length === 5, 1000, 'new track retry 2');
    artwork.loads[4].resolve(null);
    await sleep(150);
    eq(artwork.loads.length, 5, 'new track also stops after two retries');
    eq(artwork.loads.slice(2).every(l => l.url === 'file:///two.png'), true,
        'only the new url is loaded');
    model.destroy();
});

test('destroy cancels a pending retry', async () => {
    const {model, artwork} = make({artRetryMs: [30]});
    artwork.loads[0].resolve(null);
    await settle();
    model.destroy();
    await sleep(120);
    eq(artwork.loads.length, 1, 'no load after destroy');
});

test('network coming back retries a failed cover once past the cooldown', async () => {
    const network = new EventEmitter();
    const {model, artwork, clock} = make({artRetryMs: [], network});
    eq(listeners(network), 0, 'no listener while the cover loads');
    artwork.loads[0].resolve(null);
    await settle();
    eq(listeners(network), 1, 'listens once the cover failed');
    network.emit('network-changed', true);
    eq(artwork.loads.length, 1, 'within cooldown does nothing');
    clock.t += 6 * S;
    network.emit('network-changed', false);
    eq(artwork.loads.length, 1, 'network going away does nothing');
    network.emit('network-changed', true);
    eq(artwork.loads.length, 2, 'network back reloads');
    eq(artwork.loads[1].url, 'file:///one.png');
    network.emit('network-changed', true);
    eq(artwork.loads.length, 2, 'a load in flight is not repeated');
    artwork.loads[1].resolve(pix('ok'));
    await settle();
    clock.t += 6 * S;
    network.emit('network-changed', true);
    eq(artwork.loads.length, 2, 'nothing to retry after success');
    eq(listeners(network), 0, 'listener removed after success');
    model.destroy();
});

test('a track change or destroy stops listening to the network', async () => {
    const network = new EventEmitter();
    const {model, player, artwork} = make({artRetryMs: [], network});
    artwork.loads[0].resolve(null);
    await settle();
    eq(listeners(network), 1);
    player.update(p => {
        p.track = {...p.track, trackId: '/t/2', artUrl: 'file:///two.png'};
    });
    eq(listeners(network), 0, 'removed on track change');
    artwork.loads[1].resolve(null);
    await settle();
    eq(listeners(network), 1);
    model.destroy();
    eq(listeners(network), 0, 'removed on destroy');
});

test('retryArtwork replaces a pending automatic retry', async () => {
    const {model, artwork, clock} = make({artRetryMs: [80, 80]});
    artwork.loads[0].resolve(null);
    await settle();
    clock.t += 6 * S;
    model.retryArtwork();
    eq(artwork.loads.length, 2, 'card open reloads at once');
    await sleep(200);
    eq(artwork.loads.length, 2, 'pending timer was replaced');
    artwork.loads[1].resolve(pix('late'));
    await settle();
    eq(model.cover?.pixbuf?.name, 'late');
    model.destroy();
});

await run('nowPlaying');
