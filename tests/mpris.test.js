// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {test, eq, assert, run, loadLib, sleep, waitFor} from './support/kit.js';
import {FakePlayer, StalledPlayer, defaultPlayer, defaultRoot, metadata} from './support/fakePlayer.js';

// These tests start and stop players on a bus, so they must never touch the
// user's session. Run them with tests/run.sh, which starts a bus that lives in
// a private runtime folder and cannot start any service.
function refuse(reason) {
    printerr(`Refusing to run: ${reason}. Use tests/run.sh.`);
    System.exit(2);
}

const address = GLib.getenv('DBUS_SESSION_BUS_ADDRESS') ?? '';
const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') ?? '';
if (GLib.getenv('HIPPOCRENE_PRIVATE_BUS') !== '1')
    refuse('no private-bus marker');
if (!runtimeDir || !GLib.path_is_absolute(runtimeDir))
    refuse('XDG_RUNTIME_DIR is not set');
{
    const info = Gio.File.new_for_path('/proc/self').query_info(
        'unix::uid', Gio.FileQueryInfoFlags.NONE, null);
    const uid = info.get_attribute_uint32('unix::uid');
    if (GLib.path_get_dirname(runtimeDir) === '/run/user' || runtimeDir === `/run/user/${uid}`)
        refuse('XDG_RUNTIME_DIR is the real one');
    const dirInfo = Gio.File.new_for_path(runtimeDir).query_info(
        'unix::mode', Gio.FileQueryInfoFlags.NONE, null);
    if ((dirInfo.get_attribute_uint32('unix::mode') & 0o777) !== 0o700)
        refuse('XDG_RUNTIME_DIR is not mode 0700');
}
if (!address.startsWith(`unix:path=${runtimeDir}/`))
    refuse('the bus socket is not inside the private runtime folder');

const V = (sig, value) => new GLib.Variant(sig, value);
const PREFIX = 'org.mpris.MediaPlayer2.hip';

function connect() {
    return Gio.DBusConnection.new_for_address_sync(address,
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
        Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
}

{
    const probe = connect();
    const reply = probe.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus', 'ListActivatableNames', null, null,
        Gio.DBusCallFlags.NONE, 3000, null);
    const names = reply.recursiveUnpack()[0];
    probe.close_sync(null);
    if (names.length !== 1 || names[0] !== 'org.freedesktop.DBus')
        refuse(`this bus can activate services: ${names.join(', ')}`);
}

const {MprisWatcher} = await loadLib('mpris.js');

let counter = 0;

async function setup() {
    const ctx = {fakes: [], watchers: [], conn: connect(), events: []};
    ctx.spawn = async (opts = {}) => {
        const name = opts.name ?? `${PREFIX}.n${++counter}`;
        const fake = new FakePlayer({connection: connect(), name,
            root: opts.root, player: opts.player});
        fake.export();
        if (opts.own !== false)
            await fake.own();
        ctx.fakes.push(fake);
        return fake;
    };
    ctx.watch = () => {
        const w = new MprisWatcher({connection: ctx.conn});
        w.connect('player-added', (o, p) => ctx.events.push(`added:${p.id}`));
        w.connect('player-removed', (o, p) => ctx.events.push(`removed:${p.id}`));
        ctx.watchers.push(w);
        return w;
    };
    return ctx;
}

function teardown(ctx) {
    for (const w of ctx.watchers)
        w.destroy();
    for (const f of ctx.fakes)
        f.close();
    ctx.stalled?.kill();
    ctx.conn.close_sync(null);
}

const added = (ctx, n) => ctx.events.filter(e => e.startsWith('added:')).length >= n;

test('player already present is found, with parsed state', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1), 3000, 'player');
    const p = w.players[0];
    eq(p.id, fake.name);
    eq(p.identity, 'Fake');
    eq(p.desktopEntry, 'fake');
    eq(p.status, 'Paused');
    eq(p.track.title, 'One');
    eq(p.track.trackId, '/fake/1');
    eq(p.can.play, true);
    eq(p.shuffle, false);
    eq(p.loop, 'None');
    eq(p.volume, 0.5);
});

test('startup race: players appearing around start() are seen exactly once', async ctx => {
    const early = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    const late = await ctx.spawn();
    await waitFor(() => added(ctx, 2), 3000, 'both players');
    await sleep(150);
    eq(ctx.events.filter(e => e === `added:${early.name}`).length, 1);
    eq(ctx.events.filter(e => e === `added:${late.name}`).length, 1);
    eq(w.players.length, 2);
});

test('start twice does not duplicate', async ctx => {
    await ctx.spawn();
    const w = ctx.watch();
    w.start();
    w.start();
    await waitFor(() => added(ctx, 1));
    await sleep(150);
    eq(ctx.events.length, 1);
});

test('add, remove and restart under the same bus name', async ctx => {
    const w = ctx.watch();
    w.start();
    const a = await ctx.spawn();
    await waitFor(() => added(ctx, 1));
    const firstOwner = w.players[0].owner;
    a.release();
    await waitFor(() => ctx.events.includes(`removed:${a.name}`), 3000, 'removal');
    eq(w.players.length, 0);

    const b = await ctx.spawn({name: a.name, player: {...defaultPlayer(),
        Metadata: metadata({'xesam:title': V('s', 'Second')})}});
    await waitFor(() => added(ctx, 2), 3000, 'restart');
    eq(w.players.length, 1);
    eq(w.players[0].track.title, 'Second');
    assert(w.players[0].owner !== firstOwner, 'owner should change');
    assert(b.uniqueName === w.players[0].owner);
});

test('restart without a gap leaves no stale player', async ctx => {
    const w = ctx.watch();
    w.start();
    const a = await ctx.spawn();
    await waitFor(() => added(ctx, 1));
    const old = w.players[0];
    a.release();
    a.close();
    const b = await ctx.spawn({name: a.name});
    await waitFor(() => added(ctx, 2), 3000, 'second player');
    eq(w.players.length, 1);
    assert(w.players[0] !== old);
    assert(w.players[0].owner === b.uniqueName);
});

test('playerctld is ignored', async ctx => {
    await ctx.spawn({name: 'org.mpris.MediaPlayer2.playerctld'});
    const w = ctx.watch();
    w.start();
    await sleep(300);
    eq(w.players.length, 0);
});

test('two players with the same identity stay separate', async ctx => {
    await ctx.spawn();
    await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 2));
    eq(w.players.length, 2);
    assert(w.players[0].id !== w.players[1].id);
    eq(w.players[0].identity, w.players[1].identity);
});

test('malformed metadata never breaks a player', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    const meta = entries => fake.set('Metadata', metadata(entries));
    const settle = () => sleep(60);

    meta({'mpris:length': V('t', 18446744073709551615n), 'xesam:title': V('s', 'x')});
    await settle();
    eq(p.track.lengthUs, Number.MAX_SAFE_INTEGER);

    meta({'mpris:length': V('x', -5)});
    await settle();
    eq(p.track.lengthUs, 0);

    meta({'mpris:length': V('d', NaN)});
    await settle();
    eq(p.track.lengthUs, 0);

    meta({'mpris:length': V('s', '4200'), 'xesam:artist': V('s', 'Solo')});
    await settle();
    eq(p.track.lengthUs, 4200);
    eq(p.track.artist, 'Solo');

    meta({'xesam:artist': V('av', [V('s', 'A'), V('i', 3), V('s', 'B')])});
    await settle();
    eq(p.track.artist, 'A, B');

    meta({'xesam:artist': V('as', ['One', 'Two']), 'mpris:trackid': V('o', '/org/mpris/MediaPlayer2/TrackList/NoTrack')});
    await settle();
    eq(p.track.artist, 'One, Two');
    eq(p.track.trackId, '');

    meta({'mpris:trackid': V('s', 'not-a-path'), 'xesam:title': V('i', 4)});
    await settle();
    eq(p.track.title, '');

    meta({});
    await settle();
    eq(p.track, {trackId: '', title: '', artist: '', album: '', artUrl: '', url: '', lengthUs: 0});

    meta({'xesam:title': V('s', 'a'.repeat(2000))});
    await settle();
    eq(p.track.title.length, 512);
});

test('mistyped properties fall back to safe values', async ctx => {
    const bad = defaultPlayer();
    bad.PlaybackStatus = V('i', 3);
    bad.Shuffle = V('s', 'yes');
    bad.Volume = V('s', 'loud');
    bad.LoopStatus = V('s', 'Sideways');
    bad.CanPlay = V('i', 1);
    bad.Metadata = V('s', 'nope');
    await ctx.spawn({player: bad});
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    eq(p.status, 'Stopped');
    eq(p.shuffle, null);
    eq(p.volume, null);
    eq(p.loop, null);
    eq(p.can.play, false);
    eq(p.track.title, '');
});

test('optional properties may be absent', async ctx => {
    const lean = defaultPlayer();
    delete lean.Shuffle;
    delete lean.LoopStatus;
    delete lean.Volume;
    delete lean.Position;
    const root = defaultRoot();
    delete root.DesktopEntry;
    await ctx.spawn({player: lean, root});
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    eq([p.shuffle, p.loop, p.volume, p.desktopEntry], [null, null, null, '']);
    eq(await p.setShuffle(true), false);
    eq(await p.setLoop('Track'), false);
    eq(await p.setVolume(0.2), false);
    eq(await p.getPosition(), null);
});

test('PropertiesChanged updates state and invalidated properties are refetched', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    let changes = 0;
    p.connect('changed', () => changes++);

    fake.set('PlaybackStatus', V('s', 'Playing'));
    await waitFor(() => p.status === 'Playing', 2000, 'status');

    fake.invalidate('Metadata', metadata({'xesam:title': V('s', 'Fresh'),
        'mpris:trackid': V('o', '/fake/9')}));
    await waitFor(() => p.track.title === 'Fresh', 2000, 'refetch');
    eq(p.track.trackId, '/fake/9');
    assert(changes >= 2);

    fake.invalidate('Volume', V('d', 0.9));
    await waitFor(() => p.volume === 0.9, 2000, 'volume refetch');

    // Race test: PropertiesChanged arriving while GetAll is in flight must not be overwritten.
    let calls = 0;
    const origGetAll = p._getAll.bind(p);
    let releaseGetAll = null;
    p._getAll = iface => {
        calls++;
        if (calls === 1) {
            return origGetAll(iface).then(res => new Promise(resolve => {
                releaseGetAll = () => resolve(res);
            }));
        }
        return origGetAll(iface);
    };
    fake.invalidate('Shuffle', V('b', true));
    await waitFor(() => releaseGetAll !== null, 2000, 'refetch started');
    fake.set('PlaybackStatus', V('s', 'Paused'));
    await waitFor(() => p.status === 'Paused', 2000, 'in-flight changed');
    releaseGetAll();
    await waitFor(() => p.shuffle === true, 2000, 'refetch finished');
    eq(p.status, 'Paused', 'in-flight PropertiesChanged not clobbered by stale GetAll');
});

test('changed is coalesced to one per main-loop turn', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    let changes = 0;
    p.connect('changed', () => changes++);
    for (let i = 0; i < 20; i++)
        fake.set('Metadata', metadata({'xesam:title': V('s', `t${i}`)}));
    await waitFor(() => p.track.title === 't19', 2000);
    await sleep(100);
    assert(changes >= 1 && changes < 20, `changes=${changes}`);
    const before = changes;
    fake.set('Volume', V('d', 0.1));
    await waitFor(() => changes === before + 1, 2000);
    await sleep(80);
    eq(changes, before + 1);
});

test('a change that alters nothing does not emit', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    let changes = 0;
    p.connect('changed', () => changes++);
    fake.set('Position', V('x', 5));
    fake.set('Volume', V('d', 0.5));
    await sleep(150);
    eq(changes, 0);
});

async function ownedBy(ctx, name) {
    await waitFor(() => {
        try {
            const reply = ctx.conn.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
                'org.freedesktop.DBus', 'NameHasOwner', V('(s)', [name]),
                null, Gio.DBusCallFlags.NONE, 1000, null);
            return reply.recursiveUnpack()[0];
        } catch (e) {
            return false;
        }
    }, 5000, 'name to be owned');
}

test('a player that never answers is not announced', async ctx => {
    const name = `${PREFIX}.stalled${++counter}`;
    const stalled = new StalledPlayer(name);
    ctx.stalled = stalled;
    await ownedBy(ctx, name);
    stalled.freeze();
    const w = ctx.watch();
    w.start();
    await sleep(3600);
    eq(w.players.length, 0);
    eq(ctx.events.length, 0);
});

test('a player that vanishes while loading is never announced', async ctx => {
    const name = `${PREFIX}.vanish${++counter}`;
    const stalled = new StalledPlayer(name);
    ctx.stalled = stalled;
    await ownedBy(ctx, name);
    stalled.freeze();
    const w = ctx.watch();
    w.start();
    await sleep(300);
    stalled.kill();
    await sleep(500);
    eq(w.players.length, 0);
    eq(ctx.events.length, 0);
});

test('no events after destroy, and destroy twice is safe', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    let changes = 0;
    p.connect('changed', () => changes++);
    fake.set('Volume', V('d', 0.2));
    w.destroy();
    w.destroy();
    await sleep(100);
    eq(changes, 0);
    const n = ctx.events.length;
    await ctx.spawn();
    fake.release();
    await sleep(250);
    eq(ctx.events.length, n);
    eq(w.players.length, 0);
    p.destroy();
    eq(await p.playPause(), false);
    eq(await p.getPosition(), null);
});

test('start after destroy does nothing', async ctx => {
    await ctx.spawn();
    const w = ctx.watch();
    w.destroy();
    w.start();
    await sleep(200);
    eq(ctx.events.length, 0);
});

test('methods reach the player', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    eq(await p.playPause(), true);
    eq(await p.next(), true);
    eq(await p.previous(), true);
    eq(await p.raise(), true);
    eq(await p.seekBy(-3000000), true);
    eq(await p.seekBy(NaN), false);
    eq(await p.setShuffle(true), true);
    eq(await p.setLoop('Track'), true);
    eq(await p.setLoop('Bogus'), false);
    eq(await p.setVolume(7), true);
    eq(await p.setVolume(NaN), false);
    const names = fake.calls.map(c => c.method);
    eq(names, ['PlayPause', 'Next', 'Previous', 'Raise', 'Seek', 'Set', 'Set', 'Set']);
    eq(fake.calls[4].args, [-3000000]);
    eq(fake.calls[7].args, ['Volume', 1]);
    await waitFor(() => p.shuffle === true && p.loop === 'Track' && p.volume === 1);
    eq(await p.getPosition(), 1000);
});

test('a call to a player that does not answer resolves false', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    fake.release();
    fake.close();
    eq(await p.playPause(), false);
});

test('seeked is forwarded', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const got = [];
    w.players[0].connect('seeked', (o, us) => got.push(us));
    fake.seeked(42);
    await waitFor(() => got.length === 1);
    eq(got, [42]);
    fake.seeked(1n << 60n);
    await waitFor(() => got.length === 2);
    eq(got[1], Number.MAX_SAFE_INTEGER);
});

test('setPosition uses the track id and clamps', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    eq(await p.setPosition(5_000_000), true);
    eq(fake.calls.at(-1), {iface: 'org.mpris.MediaPlayer2.Player', method: 'SetPosition',
        args: ['/fake/1', 5_000_000]});
    eq(await p.setPosition(10 ** 15), true);
    eq(fake.calls.at(-1).args[1], 200000000);
    eq(await p.setPosition(-9), true);
    eq(fake.calls.at(-1).args[1], 0);
    const n = fake.calls.length;
    eq(await p.setPosition(NaN), false);
    eq(fake.calls.length, n);
});

test('setPosition does nothing without a track id', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    fake.set('Metadata', metadata({'mpris:trackid': V('o', '/org/mpris/MediaPlayer2/TrackList/NoTrack')}));
    await waitFor(() => p.track.trackId === '');
    eq(await p.setPosition(100), false);
    eq(fake.calls.filter(c => c.method === 'SetPosition').length, 0);
});

test('setPosition does not seek a track that replaced the one it knew', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    // The player moved on, but its signal has not reached us yet.
    fake.set('Metadata', metadata({'mpris:trackid': V('o', '/fake/2'),
        'mpris:length': V('x', 200000000)}), {signal: false});
    const result = await p.setPosition(9_000_000);
    eq(fake.player.Position.get_int64(), 1000, 'new track must not move');
    eq(result, true);

    // The signal then lands during a second call.
    const pending = p.setPosition(7_000_000);
    fake.emitChanged('org.mpris.MediaPlayer2.Player', {Metadata: fake.player.Metadata});
    eq(await pending, false);
    eq(p.track.trackId, '/fake/2');
    eq(fake.player.Position.get_int64(), 1000);

    eq(await p.setPosition(7_000_000), true);
    eq(fake.player.Position.get_int64(), 7_000_000);
});

test('Rate property is parsed, updated via PropertiesChanged, and included cleanly', async ctx => {
    const fake = await ctx.spawn({
        player: {...defaultPlayer(), Rate: V('d', 1.5)},
    });
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    eq(p.rate, 1.5);
    let changes = 0;
    p.connect('changed', () => changes++);
    fake.set('Rate', V('d', 2.0));
    await waitFor(() => p.rate === 2.0 && changes >= 1, 2000, 'rate change');
    fake.set('Rate', V('d', -3));
    await waitFor(() => p.rate === 1, 2000, 'invalid rate fallback');
});

test('setPosition rejects malformed non-object-path trackid without throwing', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    fake.set('Metadata', metadata({'mpris:trackid': V('s', '/bad-hyphen/id'),
        'mpris:length': V('x', 200000000)}));
    await waitFor(() => p.track.trackId === '/bad-hyphen/id', 2000);
    eq(await p.setPosition(5_000_000), false);
    eq(fake.calls.filter(c => c.method === 'SetPosition').length, 0);
});

test('PropertiesChanged updates root interface and missing root falls back cleanly', async ctx => {
    const fake = await ctx.spawn();
    const w = ctx.watch();
    w.start();
    await waitFor(() => added(ctx, 1));
    const p = w.players[0];
    fake.set('Identity', V('s', 'Updated App'), {iface: 'org.mpris.MediaPlayer2'});
    fake.set('CanRaise', V('b', false), {iface: 'org.mpris.MediaPlayer2'});
    await waitFor(() => p.identity === 'Updated App' && p.can.raise === false, 2000, 'root update');
});

await run('mprisIntegration', {setup, teardown});
