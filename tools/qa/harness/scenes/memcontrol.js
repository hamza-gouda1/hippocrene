// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Control scene for memory measurements: loads no extension code and animates
// plain widgets at 30 fps (closed-like) and 60 fps (open-like).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const round = x => Math.round(x * 100) / 100;

export default async function ({wait, memory, graphics}) {
    const rawBasePss = await memory();
    const rawBaseGpu = graphics();
    await wait(5000);

    const basePss = await memory();
    const baseGpu = graphics();
    const gpuDelta = () => baseGpu === null ? null : round(graphics() - baseGpu);

    // Stage 1: closed-like 30 fps animation via 33 ms timer on a notch-sized widget.
    const notch = new St.Widget({
        style: 'background-color: #262b36; border-radius: 15px;',
        x: 755,
        y: 4,
        width: 410,
        height: 30,
    });
    Main.layoutManager.uiGroup.add_child(notch);
    let tick = 0;
    let timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
        tick++;
        notch.opacity = 220 + Math.round(35 * Math.sin(tick * 0.15));
        return GLib.SOURCE_CONTINUE;
    });
    await wait(4000);
    const pssClosed = round(await memory() - basePss);
    const gpuClosed = gpuDelta();

    // Stage 2: open-like 60 fps animation via Clutter.Timeline on a card-sized widget.
    GLib.source_remove(timerId);
    timerId = 0;

    const card = new St.Widget({
        style: 'background-color: #171a21; border-radius: 30px;',
        x: 740,
        y: 44,
        width: 440,
        height: 380,
    });
    Main.layoutManager.uiGroup.add_child(card);
    let phase = 0;
    const timeline = new Clutter.Timeline({
        actor: card,
        duration: 1000,
        repeat_count: -1,
    });
    const frameId = timeline.connect('new-frame', () => {
        phase += 0.08;
        card.translation_y = Math.sin(phase) * 2;
    });
    timeline.start();
    await wait(4000);
    const pssOpen = round(await memory() - basePss);
    const gpuOpen = gpuDelta();

    // Stage 3: stopped/hidden after destroying widgets.
    timeline.stop();
    timeline.disconnect(frameId);
    timeline.actor = null;
    card.destroy();
    notch.destroy();
    await wait(1500);
    const pssAfter = round(await memory() - basePss);
    const gpuAfter = gpuDelta();

    return {
        failed: [],
        settleDropPss: round(basePss - rawBasePss),
        settleDropGpu: baseGpu === null ? null : round(baseGpu - rawBaseGpu),
        basePss: round(basePss),
        baseGpu: baseGpu === null ? null : round(baseGpu),
        pssClosed,
        gpuClosed,
        pssOpen,
        gpuOpen,
        pssAfter,
        gpuAfter,
    };
}
