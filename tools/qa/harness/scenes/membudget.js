// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Measures Shell PSS and graphics memory across extension states without
// taking screenshots.

import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const round = x => Math.round(x * 100) / 100;

export default async function ({wait, memory, graphics}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };

    const rawBasePss = await memory();
    const rawBaseGpu = graphics();
    await wait(5000);

    const basePss = await memory();
    const baseGpu = graphics();
    const gpuDelta = () => baseGpu === null ? null : round(graphics() - baseGpu);

    result.settleDropPss = round(basePss - rawBasePss);
    result.settleDropGpu = baseGpu === null ? null : round(baseGpu - rawBaseGpu);
    result.basePss = round(basePss);
    result.baseGpu = baseGpu === null ? null : round(baseGpu);

    Main.extensionManager.enableExtension(UUID);
    await wait(2500);
    const ext = Main.extensionManager.lookup(UUID);
    expect(ext?.state === ENABLED, `enabled (${ext?.error ?? 'no error'})`);
    if (ext?.state !== ENABLED)
        return result;

    result.pssEnabled = round(await memory() - basePss);
    result.gpuEnabled = gpuDelta();

    let dir = null;
    let player = null;
    try {
        dir = GLib.Dir.make_tmp('hpqa-mem-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(4000);

        result.pssClosed = round(await memory() - basePss);
        result.gpuClosed = gpuDelta();

        const button = Main.panel.statusArea.hippocrene;
        const notch = ext.stateObj._parts.at(-1);
        button.menu.open();
        await wait(3500);

        result.pssOpen = round(await memory() - basePss);
        result.gpuOpen = gpuDelta();
        result.liquidSize = [notch._liquid.actor.width, notch._liquid.actor.height];
        const [cw, ch] = notch._card._cover.actor.get_size();
        result.coverSize = [cw, ch];

        button.menu.close(true);
        await wait(3000);
        result.pssAfterClose = round(await memory() - basePss);
        result.gpuAfterClose = gpuDelta();

        player.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
        await wait(4000);
        result.pssPaused = round(await memory() - basePss);
        result.gpuPaused = gpuDelta();

        player.close();
        player = null;
        await wait(1500);
        Main.extensionManager.disableExtension(UUID);
        await wait(1500);
        result.pssDisabled = round(await memory() - basePss);
        result.gpuDisabled = gpuDelta();

        return result;
    } finally {
        player?.close();
        if (ext?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
