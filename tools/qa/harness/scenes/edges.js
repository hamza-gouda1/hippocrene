// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Text over the liquid must look the same however long the card stays open.
// Drawing it again without the liquid behind it makes its soft edges solid.
// That can happen in some frames only, so this takes many images, which
// edges.py compares.

import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const SHOTS = 12;

export default async function ({wait, shot, memory}) {
    const dir = GLib.Dir.make_tmp('hpqa-XXXXXX');
    let player = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2500);
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast',
            makeCover(`${dir}/cover.png`, 0x0d4a58ff, 0xff9b7aff)));
        await wait(3000);
        const notch = Main.extensionManager.lookup(UUID).stateObj._parts.at(-1);
        const menu = Main.panel.statusArea.hippocrene.menu;
        menu.open();
        await wait(2200);

        const names = [];
        const take = async name => {
            names.push(name);
            await shot(name);
        };
        for (let i = 0; i < SHOTS; i++) {
            await take(`time-${String(i).padStart(2, '0')}`);
            await wait(470 + 37 * i);
        }
        for (let i = 0; i < SHOTS; i++) {
            await wait(2500);
            await memory();
            await take(`idle-${String(i).padStart(2, '0')}`);
        }

        const [x, y] = notch._card.actor.get_transformed_position();
        return {failed: [], card: [Math.round(x), Math.round(y)], names};
    } finally {
        player?.close();
        try {
            Main.extensionManager.disableExtension(UUID);
        } catch (e) {
            // Extension may not have been enabled yet.
        }
        GLib.spawn_sync(null, ['rm', '-rf', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
