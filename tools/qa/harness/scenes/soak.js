// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// 1,000-cycle soak scene: 1,000 track changes (distinct covers, empty URLs,
// Arabic/long titles, active player switches) followed by 1,000 card
// opens/closes (periodic app drawer + calendar menu switches), checking PSS,
// GPU memory, open FDs, child processes and clean disable.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {song} from '../fixtures.js';
import {FakePlayer, defaultPlayer, defaultRoot} from '../support/fakePlayer.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const BUS = GLib.getenv('DBUS_SESSION_BUS_ADDRESS');

const round = (x, places = 2) => {
    const f = 10 ** places;
    return Math.round(x * f) / f;
};

function openFds() {
    const dir = GLib.Dir.open('/proc/self/fd', 0);
    let n = 0;
    while (dir.read_name() !== null)
        n++;
    dir.close();
    return n;
}

function childCount() {
    let total = 0;
    let taskDir;
    try {
        taskDir = GLib.Dir.open('/proc/self/task', 0);
    } catch (_e) {
        return 0;
    }
    for (let tid = taskDir.read_name(); tid !== null; tid = taskDir.read_name()) {
        try {
            const [, bytes] = GLib.file_get_contents(`/proc/self/task/${tid}/children`);
            const text = new TextDecoder().decode(bytes).trim();
            if (text)
                total += text.split(/\s+/).length;
        } catch (_e) {
            // Thread may exit while scanning /proc/self/task.
        }
    }
    taskDir.close();
    return total;
}

function olsSlope(xs, ys) {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
        const dx = xs[i] - mx;
        sxx += dx * dx;
        sxy += dx * (ys[i] - my);
    }
    return sxx > 0 ? sxy / sxx : 0;
}

function makeSmallCover(path, idx) {
    const cover = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 128, 128);
    const r = (idx * 53 + 40) & 255;
    const g = (idx * 97 + 80) & 255;
    const b = (idx * 149 + 120) & 255;
    cover.fill(((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0);
    const half = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 128, 64);
    half.fill((((255 - r) << 24) | (((g + 90) & 255) << 16) | (((b + 45) & 255) << 8) | 0xff) >>> 0);
    half.copy_area(0, 0, 128, 64, cover, 0, 64);
    cover.savev(path, 'png', [], []);
    return GLib.filename_to_uri(path, null);
}

async function createPlayer(name, identity, track, status) {
    const connection = Gio.DBusConnection.new_for_address_sync(BUS,
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
        Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
    const player = new FakePlayer({
        connection,
        name,
        root: {...defaultRoot(), Identity: new GLib.Variant('s', identity)},
        player: {
            ...defaultPlayer(),
            PlaybackStatus: new GLib.Variant('s', status),
            Position: new GLib.Variant('x', 90000000),
            Metadata: track,
        },
    });
    player.export();
    await player.own();
    return player;
}

function emitTrack(i, activePlayer, covers) {
    const artUrl = i % 25 === 0 ? '' : covers[i % covers.length];
    const kind = i % 3;
    const title = kind === 0
        ? `Soak Track ${i}`
        : kind === 1
            ? `ضوء آخر الليل ${i}`
            : `Long Symphony No. ${i} in E-Flat Major for Headless Strings and Glass`;
    const artist = kind === 1 ? `شارع البحر ${i}` : `Performer ${i}`;
    activePlayer.set('Metadata', song(`t_${i}`, title, artist, artUrl));
}

async function runTrackSoak({wait, sample, covers, playerA, playerB, getButton}) {
    getButton().menu.open();
    await wait(500);

    let aActive = true;
    for (let i = 1; i <= 200; i++) {
        if (i === 100) {
            playerA.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
            playerB.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
            aActive = false;
        }
        emitTrack(i, aActive ? playerA : playerB, covers);
        await wait(i % 10 === 0 ? 45 : 10);
    }
    playerB.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
    playerA.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
    aActive = true;
    await wait(500);
    const trackSamples = [await sample(0)];

    for (let i = 1; i <= 1000; i++) {
        if (i % 50 === 0) {
            if (aActive) {
                playerA.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
                playerB.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
            } else {
                playerB.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
                playerA.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
            }
            aActive = !aActive;
        }
        emitTrack(i + 200, aActive ? playerA : playerB, covers);
        await wait(i % 10 === 0 ? 45 : 10);
        if (i % 100 === 0) {
            await wait(500);
            trackSamples.push(await sample(i));
        }
    }

    getButton().menu.close(false);
    await wait(400);
    if (!aActive) {
        playerB.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
        playerA.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
    }
    return trackSamples;
}

async function runOpenSoak({wait, sample, covers, playerA, clock, getButton, getNotch}) {
    playerA.set('Metadata', song('open_base', 'Glass Harbour', 'Hollow Coast', covers[0]));
    await wait(400);

    for (let i = 1; i <= 20; i++) {
        getButton().menu.open();
        await wait(20);
        if ((i === 5 || i === 15) && getNotch()._card._footer.visible) {
            getNotch()._card._footer.emit('clicked', 1);
            await wait(35);
            getNotch()._card._footer.emit('clicked', 1);
            await wait(25);
        }
        if (i === 10 || i === 19) {
            clock.menu.open();
            await wait(30);
            clock.menu.close(false);
            await wait(20);
        } else {
            getButton().menu.close(i === 8 || i === 16);
            await wait(i === 8 || i === 16 ? 45 : 20);
        }
    }
    if (getButton().menu.isOpen)
        getButton().menu.close(false);
    await wait(1500);
    const openSamples = [await sample(0)];

    for (let i = 1; i <= 1000; i++) {
        getButton().menu.open();
        await wait(18);
        if (i % 20 === 0 && getNotch()._card._footer.visible) {
            getNotch()._card._footer.emit('clicked', 1);
            await wait(35);
            if (i % 40 !== 0) {
                getNotch()._card._footer.emit('clicked', 1);
                await wait(25);
            }
        }
        if (i % 50 === 0) {
            clock.menu.open();
            await wait(30);
            clock.menu.close(false);
            await wait(20);
        } else {
            getButton().menu.close(i % 25 === 0);
            await wait(i % 25 === 0 ? 45 : 18);
        }
        if (i % 100 === 0) {
            if (getButton().menu.isOpen)
                getButton().menu.close(false);
            await wait(1500);
            openSamples.push(await sample(i));
        }
    }
    return {
        openSamples,
        coverOk: getNotch()._model.cover !== null,
    };
}

export default async function ({wait, memory, graphics}) {
    const failed = [];
    const expect = (ok, what) => {
        if (!ok)
            failed.push(what);
    };

    const box = Main.panel._centerBox;
    const clock = Main.panel.statusArea.dateMenu;
    const untouched = {
        children: box.get_n_children(),
        style: box.style_class,
        redirect: Main.panel.offscreen_redirect,
        uiGroup: Main.layoutManager.uiGroup.get_n_children(),
    };
    const baseChildren = childCount();

    const dir = GLib.Dir.make_tmp('hpqa-soak-XXXXXX');
    let playerA = null;
    let playerB = null;

    try {
        const covers = Array.from({length: 20}, (_, i) =>
            makeSmallCover(`${dir}/cover-${i}.png`, i));

        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        const ext = () => Main.extensionManager.lookup(UUID);
        expect(ext()?.state === ENABLED, `enabled (${ext()?.error ?? 'no error'})`);
        if (ext()?.state !== ENABLED)
            return {failed};

        const getNotch = () => ext().stateObj._parts.at(-1);
        const getButton = () => Main.panel.statusArea.hippocrene;

        playerA = await createPlayer('org.mpris.MediaPlayer2.soakA', 'Music',
            song('init_a', 'Glass Harbour', 'Hollow Coast', covers[0]), 'Playing');
        playerB = await createPlayer('org.mpris.MediaPlayer2.soakB', 'Video',
            song('init_b', 'Silver Pine', 'North Wind', covers[1]), 'Paused');
        await wait(1000);

        expect(getNotch()._model.cover !== null, 'initial cover loaded before soak');

        const sample = async step => {
            const pss = await memory();
            const gpu = graphics();
            const total = pss + (gpu ?? 0);
            return {
                step,
                pss: round(pss),
                gpu: gpu === null ? null : round(gpu),
                total: round(total),
                fds: openFds(),
                children: childCount(),
            };
        };

        const trackSamples = await runTrackSoak({
            wait, sample, covers, playerA, playerB, getButton,
        });
        const {openSamples, coverOk} = await runOpenSoak({
            wait, sample, covers, playerA, clock, getButton, getNotch,
        });

        expect(ext()?.state === ENABLED, 'still enabled after soak');
        expect(coverOk, 'cover model intact after soak');

        const analyze = samples => {
            const xs = samples.map(s => s.step);
            const pssSlope = olsSlope(xs, samples.map(s => s.pss));
            const hasGpu = samples.every(s => s.gpu !== null);
            const gpuSlope = hasGpu ? olsSlope(xs, samples.map(s => s.gpu)) : null;
            return {
                start: samples[0],
                end: samples.at(-1),
                fdDelta: samples.at(-1).fds - samples[0].fds,
                totalDeltaMb: round(samples.at(-1).total - samples[0].total, 3),
                pssSlopePerStep: round(pssSlope, 5),
                gpuSlopePerStep: gpuSlope === null ? null : round(gpuSlope, 5),
            };
        };

        const trackStats = analyze(trackSamples);
        const openStats = analyze(openSamples);

        expect(trackStats.end.children <= baseChildren,
            `no leaked children after track soak (${trackStats.end.children} vs base ${baseChildren})`);
        expect(openStats.end.children <= baseChildren,
            `no leaked children after open soak (${openStats.end.children} vs base ${baseChildren})`);
        expect(trackStats.fdDelta <= 4, `track soak FD delta within 4 (${trackStats.fdDelta})`);
        expect(openStats.fdDelta <= 4, `open soak FD delta within 4 (${openStats.fdDelta})`);
        expect(trackStats.totalDeltaMb <= 5, `track soak total growth <= 5 MB (${trackStats.totalDeltaMb})`);
        expect(openStats.totalDeltaMb <= 5, `open soak total growth <= 5 MB (${openStats.totalDeltaMb})`);
        expect(trackStats.pssSlopePerStep <= 0.005, `track soak PSS slope <= 0.005 (${trackStats.pssSlopePerStep})`);
        expect(openStats.pssSlopePerStep <= 0.005, `open soak PSS slope <= 0.005 (${openStats.pssSlopePerStep})`);
        if (trackStats.gpuSlopePerStep !== null)
            expect(trackStats.gpuSlopePerStep <= 0.005, `track soak GPU slope <= 0.005 (${trackStats.gpuSlopePerStep})`);
        if (openStats.gpuSlopePerStep !== null)
            expect(openStats.gpuSlopePerStep <= 0.005, `open soak GPU slope <= 0.005 (${openStats.gpuSlopePerStep})`);

        playerA.close();
        playerA = null;
        playerB.close();
        playerB = null;
        await wait(500);

        const refs = (() => {
            const out = {};
            const parts = ext().stateObj._parts;
            const n = parts.at(-1);
            const b = Main.panel.statusArea.hippocrene;
            const seen = new Map();
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                const base = p?.constructor?.name || `part${i}`;
                const cnt = (seen.get(base) ?? 0) + 1;
                seen.set(base, cnt);
                out[cnt === 1 ? base : `${base}#${cnt}`] = new WeakRef(p);
            }
            out.button = new WeakRef(b);
            out.menu = new WeakRef(b.menu);
            out.card = new WeakRef(n._card);
            out.liquid = new WeakRef(n._liquid);
            return out;
        })();
        Main.extensionManager.disableExtension(UUID);
        await wait(500);
        for (let i = 0; i < 4; i++) {
            System.gc();
            await wait(400);
        }
        const survivors = Object.entries(refs)
            .filter(([, ref]) => ref.deref() !== undefined)
            .map(([name]) => name);
        expect(survivors.length === 0, `clean disable after soak (survivors: ${survivors.join(', ')})`);
        expect(Main.panel.statusArea.hippocrene === undefined &&
            box.get_n_children() === untouched.children &&
            box.style_class === untouched.style &&
            Main.panel.offscreen_redirect === untouched.redirect &&
            Main.layoutManager.uiGroup.get_n_children() === untouched.uiGroup,
        'disabling after soak restores the panel exactly');

        return {
            failed,
            baseChildren,
            survivors,
            trackStats,
            openStats,
            trackSamples,
            openSamples,
        };
    } finally {
        playerA?.close();
        playerB?.close();
        GLib.spawn_sync(null, ['rm', '-rf', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
