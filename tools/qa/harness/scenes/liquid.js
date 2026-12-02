// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// The liquid on its own: it moves, rests, frees its buffer and follows the
// system's animation setting. contrast.py checks the images.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Liquid} from '../lib/liquid.js';

const NOTCH = {x: 755, y: 2, width: 410, height: 30};
const CARD = {x: 740, y: 44, width: 440, height: 380};
const SEA = [[0.56, 0.89, 0.84], [0.18, 0.55, 0.58], [1, 0.61, 0.48]];
// Close to the worst case for text: a pale, nearly white cover.
const PALE = [[1, 0.95, 0.7], [0.95, 0.8, 0.5], [1, 0.9, 0.6]];

export default async function ({wait, shot, memory}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const holder = new St.Widget({layout_manager: new Clutter.FixedLayout()});
    Main.layoutManager.uiGroup.add_child(holder);

    let liquid = null;
    let inhibited = false;
    try {
        let clock = 0;
        const before = await memory();
        liquid = new Liquid({
            parent: holder,
            energy: dt => {
                clock += dt;
                return [Math.exp(-4 * (clock * 1.8 % 1)), 0.5, 0.4];
            },
        });
        let draws = 0;
        const draw = liquid._draw.bind(liquid);
        liquid._draw = () => {
            draws++;
            draw();
        };
        const rate = async ms => {
            draws = 0;
            await wait(ms);
            return Math.round(draws / ms * 1e4) / 10;
        };
        const buffer = () => [liquid.actor.width, liquid.actor.height];
        const same = (a, b) => a[0] === b[0] && a[1] === b[1];

        liquid.setPalette(SEA);
        liquid.setNotch(NOTCH);
        await wait(4000);
        const closed = result.closedBuffer = buffer();
        result.fpsStill = await rate(2000);
        expect(result.fpsStill === 0 && !liquid._timeline.is_playing() && !liquid._timerId,
            'no frames or timers while still');

        liquid.setPlaying(true);
        await wait(800);
        result.fpsClosed = await rate(3000);
        expect(Math.abs(result.fpsClosed - 30) < 2, '30 fps while closed');
        expect(!liquid._timeline.is_playing(), 'no per-refresh wake-ups while closed');
        liquid.actor.hide();
        expect(await rate(1000) === 0 && !liquid._timerId, 'no frames or timers while hidden');
        liquid.actor.show();
        expect(await rate(1500) > 25, 'starts again when shown');

        liquid.open(CARD);
        await wait(150);
        await shot('drip');
        result.openBuffer = buffer();
        await wait(250);
        await shot('pour');
        await wait(1500);
        await shot('open');
        result.fpsOpen = await rate(3000);
        expect(Math.abs(result.fpsOpen - 60) < 3, '60 fps while open');
        result.memoryAddedAfterScreenshots = Math.round((await memory() - before) * 10) / 10;

        for (let i = 0; i < 4; i++)
            liquid.ripple(960, 250, 1);
        await wait(230);
        await shot('shock');
        await wait(3000);
        liquid.setPalette(PALE);
        await wait(1800);
        for (let i = 0; i < 4; i++)
            liquid.ripple(960, 250, 1);
        await wait(200);
        await shot('pale');

        liquid.close();
        await wait(220);
        await shot('closing');
        await wait(2500);
        expect(same(buffer(), closed), 'the buffer shrinks after closing');
        liquid.setPlaying(false);
        await wait(5000);
        expect(await rate(1500) === 0, 'no frames after pausing');

        for (let i = 0; i < 2; i++) {
            liquid.open(CARD);
            await wait(60);
            liquid.close();
            await wait(60);
        }
        await wait(3500);
        expect(same(buffer(), closed), 'the buffer shrinks after quick toggles');
        expect(await rate(1500) === 0, 'no frames after quick toggles');

        // Re-enabling animations while playing must wake the liquid back up.
        liquid.setPlaying(true);
        await wait(500);
        St.Settings.get().inhibit_animations();
        inhibited = true;
        liquid.open(CARD);
        await wait(200);
        expect(liquid._body.pos[3] === CARD.height, 'opens at once without animations');
        expect(await rate(1000) === 0, 'no frames without animations');
        liquid.close();
        await wait(200);
        expect(same(buffer(), closed), 'closes at once without animations');
        St.Settings.get().uninhibit_animations();
        inhibited = false;
        expect(await rate(1200) > 20, 'wakes up when animations are re-enabled while playing');
        liquid.setPlaying(false);
        await wait(3500);

        liquid.destroy();
        liquid.destroy();
        // Methods called after destroy must not throw.
        liquid.setNotch(NOTCH);
        liquid.open(CARD);
        liquid.close();
        liquid.ripple(960, 250, 1);
        liquid.setPalette(SEA);
        liquid.setPlaying(true);
        liquid.setCalm(true);
        liquid = null;
        await wait(500);
        return result;
    } finally {
        if (inhibited)
            St.Settings.get().uninhibit_animations();
        liquid?.destroy();
        holder.destroy();
    }
}
