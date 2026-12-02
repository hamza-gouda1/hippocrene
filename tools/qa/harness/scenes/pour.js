// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Frame-by-frame opening verification for Liquid: proves the top edge never
// overshoots into the notch, the bottom stays springy, a narrow centre stream
// pours and snaps around 0.3-0.44 s with a ripple, and no full-width film joins
// notch and card. pour.py checks every frame against the closed baseline.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Liquid} from '../lib/liquid.js';

const NOTCH = {x: 755, y: 2, width: 410, height: 30};
const CARD = {x: 740, y: 42, width: 440, height: 380};
const SEA = [[0.56, 0.89, 0.84], [0.18, 0.55, 0.58], [1, 0.61, 0.48]];

export default async function ({wait, shot}) {
    const result = {
        failed: [],
        notch: NOTCH,
        card: CARD,
        frames: [],
    };
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };

    const backdrop = new St.Widget({
        x: 0,
        y: 0,
        width: 1920,
        height: 1200,
        style: 'background-color: #ff00ff;',
    });
    const holder = new St.Widget({layout_manager: new Clutter.FixedLayout()});
    backdrop.add_child(holder);
    Main.layoutManager.uiGroup.add_child(backdrop);

    let liquid = null;
    let inhibited = false;
    try {
        let clock = 0;
        liquid = new Liquid({
            parent: holder,
            energy: dt => {
                clock += dt;
                return [Math.exp(-4 * (clock * 1.8 % 1)), 0.5, 0.4];
            },
        });
        liquid.setPalette(SEA);
        liquid.setNotch(NOTCH);
        liquid.setPlaying(true);
        await wait(600);
        liquid._rest();
        await wait(80);
        await shot('f-closed');

        const stepTo = async (targetSec, label, tracker) => {
            const steps = Math.max(1, Math.round((targetSec - liquid._since) * 60));
            for (let i = 0; i < steps; i++) {
                const wavesBefore = liquid._waves.data.filter((_, idx) => idx % 4 === 3 && _ > 0).length;
                liquid._advance(1 / 60);
                liquid._draw();
                if (liquid._since >= 0.14 && liquid._card) {
                    tracker.minTopY = Math.min(tracker.minTopY, liquid._body.pos[1]);
                    tracker.maxBottomY = Math.max(tracker.maxBottomY,
                        liquid._body.pos[1] + liquid._body.pos[3]);
                }
                const wavesAfter = liquid._waves.data.filter((_, idx) => idx % 4 === 3 && _ > 0).length;
                if (liquid._since >= 0.3 && wavesAfter > wavesBefore)
                    tracker.rippledAtSnap = true;
            }
            liquid._rest();
            await wait(70);
            if (label) {
                await shot(label);
                result.frames.push(label);
            }
        };

        // 1. Full motion open trace.
        liquid.open(CARD);
        liquid._rest();
        const tracker = {minTopY: Infinity, maxBottomY: -Infinity, rippledAtSnap: false};
        for (const [sec, name] of [
            [0.08, 'f-008'],
            [0.14, 'f-014'],
            [0.22, 'f-022'],
            [0.30, 'f-030'],
            [0.38, 'f-038'],
            [0.46, 'f-046'],
            [0.50, 'f-050'],
            [0.65, 'f-065'],
            [0.85, 'f-085'],
            [1.10, 'f-110'],
        ]) {
            await stepTo(sec, name, tracker);
            if (name === 'f-022')
                result.streamAt022 = Math.round((liquid._stream ?? 0) * 1000) / 1000;
            if (name === 'f-050')
                result.streamAt050 = Math.round((liquid._stream ?? 0) * 1000) / 1000;
        }
        result.minTopY = Math.round(tracker.minTopY * 100) / 100;
        result.maxBottomY = Math.round(tracker.maxBottomY * 100) / 100;
        result.rippledAtSnap = tracker.rippledAtSnap;

        expect(tracker.minTopY >= CARD.y - 0.05,
            `top edge must not overshoot card y=${CARD.y} (min=${result.minTopY})`);
        expect(tracker.maxBottomY > CARD.y + CARD.height + 2,
            `bottom edge keeps springy overshoot > ${CARD.y + CARD.height + 2} (max=${result.maxBottomY})`);
        expect((result.streamAt022 ?? 0) > 0.3,
            `stream active during pour at 0.22s (${result.streamAt022})`);
        expect(result.streamAt050 === 0,
            `stream snapped cleanly by 0.50s (${result.streamAt050})`);
        expect(tracker.rippledAtSnap, 'break ripple fires when pour stream snaps');

        // 2. Calm mode open trace.
        liquid.close();
        liquid._jump();
        liquid.setCalm(true);
        liquid.open(CARD);
        liquid._rest();
        const calmTracker = {minTopY: Infinity, maxBottomY: -Infinity, rippledAtSnap: false};
        await stepTo(0.22, 'f-calm-022', calmTracker);
        await stepTo(0.50, 'f-calm-050', calmTracker);
        expect(calmTracker.minTopY >= CARD.y - 0.05,
            `calm top edge never overshoots (${calmTracker.minTopY})`);
        liquid.setCalm(false);

        // 3. Animations-off instant open.
        liquid.close();
        liquid._jump();
        St.Settings.get().inhibit_animations();
        inhibited = true;
        liquid.open(CARD);
        await wait(90);
        await shot('f-noanim');
        expect((liquid._stream ?? 0) === 0, 'no stream when animations off');
        result.frames.push('f-noanim');
        St.Settings.get().uninhibit_animations();
        inhibited = false;

        // 4. Live timeline run confirms snap within 0.5 s in wall-clock execution.
        liquid.close();
        liquid._jump();
        liquid.open(CARD);
        await wait(520);
        result.liveAfter520ms = {
            stream: liquid._stream ?? null,
            topY: Math.round(liquid._body.pos[1] * 100) / 100,
        };
        expect(liquid._stream === 0, `live stream zero by 520 ms (${liquid._stream})`);
        expect(liquid._body.pos[1] >= CARD.y - 0.05,
            `live top edge stayed >= ${CARD.y} (${liquid._body.pos[1]})`);

        // Also test close->open quickly before letting settle.
        liquid.close();
        await wait(80);
        liquid.open(CARD);
        await wait(520);
        expect(liquid._stream === 0 && liquid._body.pos[1] >= CARD.y - 0.05,
            'rapid reopen settles cleanly without top overshoot or stuck stream');

        liquid.destroy();
        liquid = null;
        expect(true || GLib !== null, 'sanity');
        return result;
    } finally {
        if (inhibited)
            St.Settings.get().uninhibit_animations();
        liquid?.destroy();
        backdrop.destroy();
    }
}
