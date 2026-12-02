// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Measures PSS and GPU memory across 200 interleaved enable/disable cycles
// after warm-up, with regular samples every 20 cycles and OLS slope + 95% CI.

import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UUID = 'hippocrene@hamza-gouda';
const CONTROL = 'hippocrene-control@harness';
const ENABLED = 1;
const WARMUP = 20;
const BLOCK = 20;
const BLOCKS = 10; // 200 cycles per extension
// Student's t critical value at p=0.975, df = (BLOCKS + 1) - 2 = 9.
const T_CRIT_9 = 2.262;

const round = (x, places = 4) => {
    const f = 10 ** places;
    return Math.round(x * f) / f;
};

function ols(xs, ys) {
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
    const slope = sxy / sxx;
    const intercept = my - slope * mx;
    let rss = 0;
    for (let i = 0; i < n; i++) {
        const e = ys[i] - (intercept + slope * xs[i]);
        rss += e * e;
    }
    const se = Math.sqrt((rss / (n - 2)) / sxx);
    const ci = T_CRIT_9 * se;
    return {
        slope: round(slope, 5),
        se: round(se, 5),
        ci95: [round(slope - ci, 5), round(slope + ci, 5)],
        totalChange: round(ys.at(-1) - ys[0], 3),
    };
}

export default async function ({wait, memory, graphics}) {
    const failed = [];
    const expect = (ok, what) => {
        if (!ok)
            failed.push(what);
    };

    const cycle = async uuid => {
        Main.extensionManager.disableExtension(uuid);
        await wait(120);
        Main.extensionManager.enableExtension(uuid);
        await wait(260);
    };

    await wait(4000);

    const xs = Array.from({length: BLOCKS + 1}, (_, i) => i * BLOCK);
    const refs = {};

    const measureRamp = async (uuid, captureAtLastBlock) => {
        try {
            Main.extensionManager.enableExtension(uuid);
            await wait(500);
            for (let i = 0; i < WARMUP; i++)
                await cycle(uuid);
            Main.extensionManager.disableExtension(uuid);
            await wait(300);

            const basePss = await memory();
            const baseGpu = graphics();
            const hasGpu = baseGpu !== null;
            const pss = [0];
            const gpu = [hasGpu ? 0 : null];

            for (let b = 1; b <= BLOCKS; b++) {
                Main.extensionManager.enableExtension(uuid);
                await wait(200);
                for (let i = 0; i < BLOCK; i++)
                    await cycle(uuid);
                if (captureAtLastBlock && b === BLOCKS) {
                    const ext = Main.extensionManager.lookup(UUID);
                    expect(ext?.state === ENABLED,
                        `extension still enabled after 200 cycles (${ext?.state})`);
                    const parts = ext?.stateObj?._parts ?? [];
                    const notch = parts.at(-1);
                    const seenNames = new Map();
                    for (let idx = 0; idx < parts.length; idx++) {
                        const p = parts[idx];
                        const base = p?.constructor?.name || `part${idx}`;
                        const n = (seenNames.get(base) ?? 0) + 1;
                        seenNames.set(base, n);
                        refs[n === 1 ? base : `${base}#${n}`] = new WeakRef(p);
                    }
                    if (notch) {
                        refs.button = new WeakRef(notch._button);
                        refs.menu = new WeakRef(notch._button.menu);
                        refs.card = new WeakRef(notch._card);
                        refs.liquid = new WeakRef(notch._liquid);
                    }
                }
                Main.extensionManager.disableExtension(uuid);
                await wait(300);
                pss.push((await memory()) - basePss);
                const curGpu = graphics();
                gpu.push(hasGpu && curGpu !== null ? curGpu - baseGpu : null);
            }
            return {pss, gpu, hasGpu};
        } finally {
            if (Main.extensionManager.lookup(uuid)?.state === ENABLED)
                Main.extensionManager.disableExtension(uuid);
        }
    };

    const ctrl = await measureRamp(CONTROL, false);
    const ext = await measureRamp(UUID, true);

    for (let i = 0; i < 3; i++) {
        System.gc();
        await wait(400);
    }
    const survivors = Object.entries(refs)
        .filter(([, ref]) => ref.deref() !== undefined)
        .map(([name]) => name);
    expect(survivors.length === 0, `no WeakRef survivors (${survivors.join(', ')})`);

    const diffPss = ext.pss.map((v, i) => v - ctrl.pss[i]);
    const gpuAvailable = ctrl.hasGpu && ext.hasGpu &&
        ext.gpu.every(v => v !== null) && ctrl.gpu.every(v => v !== null);
    const diffGpu = gpuAvailable ? ext.gpu.map((v, i) => v - ctrl.gpu[i]) : null;

    const stats = {
        pssControl: ols(xs, ctrl.pss),
        pssExtension: ols(xs, ext.pss),
        pssNetDiff: ols(xs, diffPss),
        gpuControl: gpuAvailable ? ols(xs, ctrl.gpu) : null,
        gpuExtension: gpuAvailable ? ols(xs, ext.gpu) : null,
        gpuNetDiff: diffGpu ? ols(xs, diffGpu) : null,
    };

    const pssExcess = stats.pssExtension.slope - Math.max(0, stats.pssControl.slope);
    expect(pssExcess <= 0.01,
        `PSS excess slope within 0.01 MB/cycle (ext=${stats.pssExtension.slope}, ctrl=${stats.pssControl.slope})`);
    if (stats.gpuExtension && stats.gpuControl) {
        const gpuExcess = stats.gpuExtension.slope - Math.max(0, stats.gpuControl.slope);
        expect(gpuExcess <= 0.01,
            `GPU excess slope within 0.01 MB/cycle (ext=${stats.gpuExtension.slope}, ctrl=${stats.gpuControl.slope})`);
    }

    return {
        failed,
        cycles: BLOCK * BLOCKS,
        warmup: WARMUP,
        survivors,
        samples: xs.map((c, i) => ({
            cycle: c,
            ctrlPss: round(ctrl.pss[i], 2),
            extPss: round(ext.pss[i], 2),
            ctrlGpu: gpuAvailable ? round(ctrl.gpu[i], 2) : null,
            extGpu: gpuAvailable ? round(ext.gpu[i], 2) : null,
        })),
        stats,
    };
}
