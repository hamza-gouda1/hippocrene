// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Cover changes: no see-through gap, nothing left over, and no frames at rest.

import GdkPixbuf from 'gi://GdkPixbuf';
import St from 'gi://St';
import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Cover} from '../lib/cover.js';

function solid(width, height, rgba) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
    pixbuf.fill(rgba);
    return pixbuf;
}

/** A checked pattern, so distortion is visible. */
function checked(width, height, a, b) {
    const pixbuf = solid(width, height, a);
    const dark = solid(width, height, b);
    for (let y = 0; y < 6; y++) {
        for (let x = y % 2; x < 6; x += 2) {
            const w = Math.floor(width / 6);
            const h = Math.floor(height / 6);
            dark.copy_area(0, 0, w, h, pixbuf, x * w, y * h);
        }
    }
    return pixbuf;
}

export default async function ({wait, shot, memory}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    // Pure magenta behind red and white covers: any gap shows in the image.
    const back = new St.Widget({style: 'background-color: #ff00ff;', x: 600, y: 300, width: 720, height: 260});
    Main.layoutManager.uiGroup.add_child(back);
    const cover = new Cover({size: 200, radius: 18});
    cover.actor.set_position(30, 30);
    back.add_child(cover.actor);
    const small = new Cover({size: 22, radius: 11});
    small.actor.set_position(300, 30);
    back.add_child(small.actor);

    const red = checked(300, 300, 0xd02020ff, 0x801010ff);
    const white = checked(480, 270, 0xf4f4f4ff, 0xc8c8c8ff);
    cover.show(red, 1);
    small.show(red, 1);
    await wait(300);
    expect(cover.actor.get_n_children() === 1, 'the first cover appears at once');
    await shot('first');

    cover.show(white, 1);
    small.show(white, 1);
    await wait(430);
    await shot('melt-forward');
    await wait(1200);
    expect(cover.actor.get_n_children() === 1, 'the old cover is removed');
    expect(!cover._timeline.is_playing(), 'no frames once the change ends');

    cover.show(red, -1);
    await wait(430);
    await shot('melt-back');
    for (let i = 0; i < 12; i++) {
        cover.show(i % 2 ? red : white, i % 3 ? 1 : -1);
        await wait(40);
        expect(cover.actor.get_n_children() <= 2, 'quick skips keep at most two covers');
    }
    await wait(1400);
    expect(cover.actor.get_n_children() === 1, 'one cover after quick skips');

    cover.setPlaying(false);
    await wait(1200);
    await shot('paused');
    expect(!cover._timeline.is_playing(), 'no frames while paused');
    cover.setPlaying(true);
    cover.show(null, 1);
    await wait(1400);
    await shot('empty');

    cover.show(red, 1);
    await wait(100);
    back.hide();
    expect(cover.actor.get_n_children() === 1 && !cover._timeline.is_playing(),
        'hiding ends the change');
    cover.show(white, 1);
    back.show();
    await wait(200);

    // Flat covers have no edges for the colour split to act on, so only the
    // background could add magenta. Red and white both mix to equal green and blue.
    cover.show(solid(300, 300, 0xd02020ff), 1);
    await wait(1400);
    cover.show(solid(300, 300, 0xf4f4f4ff), 1);
    await wait(430);
    await shot('flat');
    await wait(1200);

    // The engine cannot see how large images are and frees them late, so
    // collect often and compare with the same images never being shown.
    const batch = async show => {
        const start = await memory();
        for (let i = 0; i < 300; i++) {
            const image = checked(300, 300, 0x204080ff + i * 256, 0x102040ff);
            if (show)
                cover.show(image, 1);
            await wait(8);
            if (i % 10 === 9)
                System.gc();
        }
        cover.show(red, 1);
        await wait(1400);
        return Math.round((await memory() - start) * 10) / 10;
    };
    result.memoryControl = await batch(false);
    result.memoryFirst300 = await batch(true);
    result.memoryNext300 = await batch(true);
    result.memoryLast300 = await batch(true);
    expect(result.memoryNext300 < 2 && result.memoryLast300 < 2,
        'covers do not add up in memory after warm-up');

    St.Settings.get().inhibit_animations();
    cover.show(red, 1);
    expect(cover.actor.get_n_children() === 1 && !cover._timeline.is_playing(),
        'changes at once without animations');
    St.Settings.get().uninhibit_animations();

    cover.show(white, 1);
    cover.destroy();
    cover.destroy();
    cover.show(red, 1);
    cover.setPlaying(false);
    back.destroy();
    small.destroy();
    await wait(400);
    return result;
}
