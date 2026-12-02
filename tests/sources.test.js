// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run, loadLib, sleep} from './support/kit.js';
import Gvc from 'gi://Gvc';

import {EventEmitter} from './support/signals.js';

const {Sources} = await loadLib('sources.js');

class FakePlayer extends EventEmitter {
    constructor(id, identity, status = 'Paused', desktopEntry = '') {
        super();
        this.id = id;
        this.identity = identity;
        this.desktopEntry = desktopEntry;
        this.status = status;
    }

    setStatus(status) {
        this.status = status;
        this.emit('changed');
    }
}

class FakeWatcher extends EventEmitter {
    constructor(players = []) {
        super();
        this.players = players;
    }

    add(p) {
        this.players = [...this.players, p];
        this.emit('player-added', p);
    }

    remove(p) {
        this.players = this.players.filter(x => x !== p);
        this.emit('player-removed', p);
    }
}

class FakeMixer extends EventEmitter {
    constructor(streams = []) {
        super();
        this.streams = streams;
        this.outputRunning = false;
    }

    restartOutputDelay() {
        this.outputRunning = false;
    }

    set(streams, outputRunning = this.outputRunning) {
        this.streams = streams;
        this.outputRunning = outputRunning;
        this.emit('changed');
    }
}

const stream = (id, name, appId = '', extra = {}) =>
    ({id, name, appId, iconName: '', volume: 1, muted: false, ...extra});
const turn = () => sleep(30);

function make(players = [], streams = []) {
    const watcher = new FakeWatcher(players);
    const mixer = new FakeMixer(streams);
    const sources = new Sources({watcher, mixer});
    let changes = 0;
    sources.connect('changed', () => changes++);
    return {watcher, mixer, sources, changes: () => changes};
}

test('initial entries and active choice', () => {
    const a = new FakePlayer('a', 'A');
    const b = new FakePlayer('b', 'B', 'Playing');
    const {sources} = make([a, b]);
    eq(sources.entries.map(e => e.key), ['media:a', 'media:b']);
    eq(sources.active.key, 'media:b');
    eq(sources.playerFor(sources.active), b);
    eq(sources.playerFor({playerId: null}), null);
    eq(sources.playerFor(null), null);
    sources.destroy();
});

test('empty has no active entry', () => {
    const {sources} = make();
    eq(sources.active, null);
    eq(sources.entries, []);
    sources.destroy();
});

test('streams merge with players and appear alone', () => {
    const a = new FakePlayer('a', 'Spotify', 'Paused', 'spotify');
    const {sources} = make([a], [stream(1, 'x', 'spotify'), stream(2, 'Game', 'game')]);
    eq(sources.entries.map(e => [e.key, e.streamIds]),
        [['media:a', [1]], ['stream:app:game', [2]]]);
    eq(sources.active.key, 'media:a');
    sources.destroy();
});

test('adding, removing and status changes are followed and coalesced', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a]);
    const b = new FakePlayer('b', 'B');
    ctx.watcher.add(b);
    a.setStatus('Playing');
    b.setStatus('Playing');
    a.setStatus('Paused');
    await turn();
    eq(ctx.changes(), 1);
    eq(ctx.sources.active.key, 'media:b');
    ctx.watcher.remove(b);
    await turn();
    eq(ctx.changes(), 2);
    eq(ctx.sources.active.key, 'media:a');
    assert(b._signals.get('changed').size === 0, 'removed player is released');
    ctx.sources.destroy();
});

test('a change that alters nothing is not announced', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a]);
    a.emit('changed');
    await turn();
    eq(ctx.changes(), 0);
    ctx.sources.destroy();
});

test('active stays on the previous entry while it plays', async () => {
    const a = new FakePlayer('a', 'A', 'Playing');
    const b = new FakePlayer('b', 'B');
    const ctx = make([a, b]);
    b.setStatus('Playing');
    await turn();
    eq(ctx.sources.active.key, 'media:a');
    ctx.sources.destroy();
});

test('select: manual choice holds while others keep playing', async () => {
    const a = new FakePlayer('a', 'A', 'Playing');
    const b = new FakePlayer('b', 'B');
    const ctx = make([a, b]);
    eq(ctx.sources.select('media:b'), true);
    eq(ctx.sources.active.key, 'media:b');
    a.emit('changed');
    await turn();
    eq(ctx.sources.active.key, 'media:b');
    eq(ctx.sources.select('media:nope'), false);
    eq(ctx.sources.active.key, 'media:b');
    ctx.sources.destroy();
});

test('select: ends when another media entry starts playing', async () => {
    const a = new FakePlayer('a', 'A');
    const b = new FakePlayer('b', 'B');
    const c = new FakePlayer('c', 'C');
    const ctx = make([a, b, c]);
    ctx.sources.select('media:a');
    b.setStatus('Playing');
    await turn();
    eq(ctx.sources.active.key, 'media:b');
    b.setStatus('Paused');
    await turn();
    eq(ctx.sources.active.key, 'media:b');
    c.setStatus('Playing');
    await turn();
    eq(ctx.sources.active.key, 'media:c');
    ctx.sources.destroy();
});

test('select: a newly appearing playing entry ends it', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a]);
    ctx.sources.select('media:a');
    const b = new FakePlayer('b', 'B', 'Playing');
    ctx.watcher.add(b);
    eq(ctx.sources.active.key, 'media:b');
    ctx.sources.destroy();
});

test('select: ends when the entry disappears and does not come back', async () => {
    const a = new FakePlayer('a', 'A');
    const b = new FakePlayer('b', 'B', 'Playing');
    const ctx = make([a, b]);
    ctx.sources.select('media:a');
    ctx.watcher.remove(a);
    eq(ctx.sources.active.key, 'media:b');
    ctx.watcher.add(a);
    eq(ctx.sources.active.key, 'media:b');
    ctx.sources.destroy();
});

test('select: a stream entry can be chosen; a stream starting does not end it', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a], [stream(1, 'Game', 'game')]);
    eq(ctx.sources.select('stream:app:game'), true);
    eq(ctx.sources.active.kind, 'stream');
    ctx.mixer.set([stream(1, 'Game', 'game')], true);
    await turn();
    eq(ctx.sources.active.kind, 'stream');
    ctx.sources.destroy();
});

test('manual choice survives a stream that starts playing', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a], [stream(1, 'Game', 'game')]);
    ctx.sources.select('media:a');
    ctx.mixer.set([stream(1, 'Game', 'game')], true);
    await turn();
    eq(ctx.sources.entries.length, 2);
    eq(ctx.sources.entries[1].playing, true);
    eq(ctx.sources.active.key, 'media:a');
    ctx.sources.select('stream:app:game');
    a.setStatus('Playing');
    await turn();
    eq(ctx.sources.active.key, 'media:a', 'a media entry starting does end it');
    ctx.sources.destroy();
});

test('a playing stream is chosen over an idle previous entry', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a], [stream(1, 'Game', 'game')]);
    eq(ctx.sources.active.key, 'media:a');
    ctx.mixer.set([stream(1, 'Game', 'game')], true);
    await turn();
    eq(ctx.sources.active.key, 'stream:app:game');
    ctx.sources.destroy();
});

test('select(null) clears the manual choice', () => {
    const a = new FakePlayer('a', 'A');
    const b = new FakePlayer('b', 'B', 'Playing');
    const ctx = make([a, b]);
    ctx.sources.select('media:a');
    ctx.sources.select(null);
    eq(ctx.sources.active.key, 'media:b');
    ctx.sources.destroy();
});

test('mixer changes update entries', async () => {
    const ctx = make([], []);
    ctx.mixer.set([stream(3, 'Radio', 'radio')], true);
    await turn();
    eq(ctx.sources.entries.length, 1);
    eq(ctx.sources.active.playing, true);
    eq(ctx.changes(), 1);
    ctx.sources.destroy();
});

test('destroy: no events afterwards, listeners released, twice is safe', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a]);
    let events = 0;
    ctx.sources.connect('changed', () => events++);
    a.setStatus('Playing');
    ctx.sources.destroy();
    ctx.sources.destroy();
    await turn();
    eq(events, 0);
    a.setStatus('Paused');
    ctx.watcher.add(new FakePlayer('z', 'Z'));
    ctx.mixer.set([stream(1, 'X', 'x')]);
    await turn();
    eq(events, 0);
    eq(ctx.sources.select('media:a'), false);
    eq(a._signals.get('changed').size, 0);
    eq(ctx.watcher._signals.get('player-added').size, 0);
    eq(ctx.mixer._signals.get('changed').size, 0);
});

// The real Mixer with a fake control: pausing a player must not hand the
// selection to a stream until the output has run for the full delay.
test('pausing media does not switch to a stream during the output delay', async () => {
    const {Mixer} = await loadLib('mixer.js');
    const sink = {state: Gvc.MixerStreamState.RUNNING, _h: new Map(), _n: 0,
        connect(n, cb) {
            this._h.set(++this._n, {n, cb});
            return this._n;
        },
        disconnect(id) {
            if (!this._h.delete(id))
                throw new Error(`FakeSink: unknown handler ${id}`);
        },
        set(state) {
            this.state = state;
            for (const h of [...this._h.values()])
                h.cb();
        }};
    const game = {id: 1, name: 'Game', application_id: 'game', icon_name: '', volume: 65536,
        is_muted: false, is_event_stream: false, _h: new Set(), _n: 0,
        get_id() {
            return 1;
        }, get_application_id() {
            return 'game';
        }, connect() {
            const id = ++this._n;
            this._h.add(id);
            return id;
        }, disconnect(id) {
            if (!this._h.delete(id))
                throw new Error(`FakeGameStream: unknown handler ${id}`);
        }};
    const timers = new Map();
    let nextTimer = 1;
    const timer = {add: (ms, cb) => {
        timers.set(nextTimer, cb);
        return nextTimer++;
    }, remove: id => timers.delete(id)};
    const control = new EventEmitter();
    Object.assign(control, {
        get_state: () => Gvc.MixerControlState.READY,
        get_vol_max_norm: () => 65536,
        get_default_sink: () => sink,
        get_sink_inputs: () => [game],
    });
    const music = new FakePlayer('m', 'Music', 'Playing', 'music');
    const watcher = new FakeWatcher([music]);
    const mixer = new Mixer({control, timer});
    const sources = new Sources({watcher, mixer});
    for (const cb of [...timers.values()])
        cb();
    timers.clear();
    eq(mixer.outputRunning, true);
    eq(sources.active.key, 'media:m');

    // Players report a pause before the output has gone idle.
    music.setStatus('Paused');
    await turn();
    await turn();
    eq(sources.active.key, 'media:m', 'while the output is still winding down');
    eq(mixer.outputRunning, false, 'a pause restarts the delay');
    eq(timers.size, 1);

    // The output goes idle, then something else starts it.
    sink.set(Gvc.MixerStreamState.IDLE);
    await turn();
    await turn();
    eq(mixer.outputRunning, false);
    eq(sources.active.key, 'media:m');
    sink.set(Gvc.MixerStreamState.RUNNING);
    await turn();
    eq(sources.active.key, 'media:m', 'still inside the delay');
    eq(timers.size, 1);
    for (const cb of [...timers.values()])
        cb();
    timers.clear();
    await turn();
    eq(sources.active.key, 'stream:app:game', 'after the delay');
    sources.destroy();
    mixer.destroy();
});

test('playerFor after destroy returns null and already-destroyed player skips disconnect', async () => {
    const a = new FakePlayer('a', 'A');
    const ctx = make([a]);
    eq(ctx.sources.playerFor(ctx.sources.active), a);
    a.destroyed = true;
    a.disconnect = () => {
        throw new Error('must not disconnect destroyed player');
    };
    ctx.watcher.remove(a);
    ctx.mixer.emit('changed');
    ctx.sources.destroy();
    eq(ctx.sources.playerFor({playerId: 'a'}), null);
    await turn();
});

await run('sources');
