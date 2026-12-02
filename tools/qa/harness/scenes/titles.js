// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Notch title fitting with Pango measurement: drops trailing bracketed suffixes
// when constrained, preserves LTR/RTL direction cleanly, cuts only at word
// boundaries with ellipsis, handles single long words safely, and keeps full
// titles inside the card.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;

export default async function ({wait, shot}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);
    const notch = () => extension()?.stateObj?._parts?.at(-1) ?? null;

    let dir = null;
    let player = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-titles-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);

        const mixed = "La Vie D'artiste [حكاية طويلة جداً]";
        player = await startPlayer(song('one', mixed, 'Coast', sea));
        await wait(2800);

        const button = Main.panel.statusArea.hippocrene;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const titleLimit = notch()?._settings.get_int('title-width') * scale;

        expect(notch()?._title?.text === "La Vie D'artiste",
            `mixed title drops Arabic bracketed suffix in notch (got ${JSON.stringify(notch()?._title?.text)})`);
        expect(notch()?._title?.text_direction === Clutter.TextDirection.LTR,
            `mixed title remainder stays LTR in notch (dir=${notch()?._title?.text_direction})`);
        expect(!/[\u0600-\u06FF\[]/.test(notch()?._title?.text ?? ''),
            `mixed notch title has no stray bracket or Arabic char (${notch()?._title?.text})`);
        expect(notch()?._button?.accessible_name === mixed,
            'accessible name keeps full mixed title');
        expect(notch()?._title?.width <= titleLimit + 1,
            `mixed notch title fits width limit (${notch()?._title?.width} <= ${titleLimit + 1})`);
        await shot('titles-mixed-closed');

        button.menu.open();
        await wait(900);
        expect(notch()?._card?._title?.text === mixed,
            `card keeps full mixed title (got ${JSON.stringify(notch()?._card?._title?.text)})`);
        await shot('titles-mixed-open');
        button.menu.close(false);
        await wait(450);

        // 2. Arabic title with trailing bracketed suffix
        const arabic = 'ضوء آخر الليل في شارع البحر (نسخة حفلة مباشرة)';
        player.set('Metadata', song('two', arabic, 'شارع البحر', sea));
        await wait(900);
        const arabicShown = notch()?._title?.text ?? '';
        expect(!arabicShown.includes('(') && !arabicShown.includes(')') && arabicShown.length > 0,
            `Arabic notch title drops bracketed suffix cleanly (got ${JSON.stringify(arabicShown)})`);
        expect(notch()?._title?.text_direction === Clutter.TextDirection.RTL,
            `Arabic notch title stays RTL (dir=${notch()?._title?.text_direction})`);
        expect(notch()?._title?.width <= titleLimit + 1,
            `Arabic notch title fits width limit (${notch()?._title?.width} <= ${titleLimit + 1})`);
        await shot('titles-arabic');

        button.menu.open();
        await wait(600);
        expect(notch()?._card?._title?.text === arabic,
            `card keeps full Arabic title (got ${JSON.stringify(notch()?._card?._title?.text)})`);
        button.menu.close(false);
        await wait(450);

        // 3. Long Latin title without brackets -> word boundary + ellipsis
        const longLatin = 'The Longest Midnight Journey Across Every Northern Harbour';
        player.set('Metadata', song('three', longLatin, 'Atlantic', sea));
        await wait(900);
        const longShown = notch()?._title?.text ?? '';
        const longPrefix = longShown.endsWith('…') ? longShown.slice(0, -1) : '';
        expect(longShown.endsWith('…') && longPrefix.length > 0 &&
            longLatin.startsWith(longPrefix) && longLatin[longPrefix.length] === ' ',
        `long Latin title truncates at word boundary with ellipsis (got ${JSON.stringify(longShown)})`);
        expect(notch()?._title?.text_direction === Clutter.TextDirection.LTR,
            'long Latin notch title stays LTR');
        expect(notch()?._title?.width <= titleLimit + 1,
            `long Latin notch title fits width limit (${notch()?._title?.width} <= ${titleLimit + 1})`);
        await shot('titles-long');

        button.menu.open();
        await wait(600);
        expect(notch()?._card?._title?.text === longLatin,
            `card keeps full long Latin title (got ${JSON.stringify(notch()?._card?._title?.text)})`);
        button.menu.close(false);
        await wait(450);

        // 4. Single very long word -> clamped by label width without JS character split
        const singleWord = 'SupercalifragilisticexpialidociousAntidisestablishmentarianism';
        player.set('Metadata', song('four', singleWord, 'Lexicon', sea));
        await wait(900);
        expect(notch()?._title?.text === singleWord,
            `single word stays unsplit in JS (got ${JSON.stringify(notch()?._title?.text)})`);
        expect(notch()?._title?.width <= titleLimit + 1,
            `single word notch label stays within width limit (${notch()?._title?.width} <= ${titleLimit + 1})`);
        await shot('titles-singleword');

        return result;
    } finally {
        player?.close();
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
