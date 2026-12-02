// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Compatibility scene with the Bordeaux 56 px panel theme plus read-only copies
// of bordeaux-aura and blur-my-shell. Verifies a single liquid notch shape, no
// duplicate capsules or popup highlights, no external blur/bevel on Hippocrene,
// working clock/calendar, and readable neighbouring indicators.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const HIPPOCRENE = 'hippocrene@hamza-gouda';
const BORDEAUX_AURA = 'bordeaux-aura@hamza-gouda';
const BLUR_MY_SHELL = 'blur-my-shell@aunetx';
const ENABLED = 1;

function walk(actor, fn) {
    if (!actor)
        return;
    fn(actor);
    for (const child of actor.get_children?.() ?? [])
        walk(child, fn);
}

export default async function ({wait, shot}) {
    const result = {failed: [], panelHeight: 0};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = uuid => Main.extensionManager.lookup(uuid);
    const notch = () => extension(HIPPOCRENE)?.stateObj?._parts?.at(-1) ?? null;

    const themeCss = GLib.getenv('HPQA_THEME_CSS');
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    let sheet = null;
    let dir = null;
    let player = null;
    let other = null;
    const enabled = [];
    try {
        expect(Boolean(themeCss), 'HPQA_THEME_CSS provided for Bordeaux scene');
        if (themeCss) {
            sheet = Gio.File.new_for_path(themeCss);
            theme.load_stylesheet(sheet);
            await wait(300);
        }
        result.panelHeight = Main.panel.height;
        expect(Main.panel.height >= 54,
            `Bordeaux panel is ~56 px (got ${Main.panel.height})`);

        for (const uuid of [BORDEAUX_AURA, BLUR_MY_SHELL, HIPPOCRENE]) {
            expect(Boolean(extension(uuid)), `${uuid} is installed in isolated session`);
            if (extension(uuid)) {
                Main.extensionManager.enableExtension(uuid);
                enabled.push(uuid);
            }
        }
        await wait(2500);
        for (const uuid of enabled) {
            expect(extension(uuid)?.state === ENABLED,
                `${uuid} enabled (${extension(uuid)?.error ?? extension(uuid)?.state})`);
        }
        expect(extension(HIPPOCRENE)?.state === ENABLED,
            `${HIPPOCRENE} enabled (${extension(HIPPOCRENE)?.error ?? extension(HIPPOCRENE)?.state})`);
        if (extension(HIPPOCRENE)?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-bordeaux-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(3500);

        const button = Main.panel.statusArea.hippocrene;
        const centerBox = Main.panel._centerBox;
        expect(button?.visible === true, 'notch visible under Bordeaux theme + extensions');

        // 1. No duplicate capsule on #panelCenter and no pill highlight on notch button.
        const centerTheme = centerBox.get_theme_node();
        const centerBg = centerTheme.get_background_color();
        const centerBorderW = centerTheme.get_border_width(St.Side.TOP);
        const centerBorderC = centerTheme.get_border_color(St.Side.TOP);
        const btnBgClosed = button.get_theme_node().get_background_color();
        expect(centerBg.alpha === 0 && (centerBorderW === 0 || centerBorderC.alpha === 0),
            `#panelCenter has no duplicate capsule (bgAlpha=${centerBg.alpha}, border=${centerBorderW}/${centerBorderC.alpha})`);
        expect(btnBgClosed.alpha === 0,
            `closed notch button has no highlight (alpha=${btnBgClosed.alpha})`);
        await shot('bordeaux-closed');

        // 2. Open card: no blur-my-shell or bordeaux-aura popup double-surfaces,
        // no notch button :checked burgundy fill.
        button.menu.open();
        await wait(1400);
        const btnBgOpen = button.get_theme_node().get_background_color();
        expect(btnBgOpen.alpha === 0,
            `open notch button has no checked highlight (alpha=${btnBgOpen.alpha})`);
        let externalPopupActors = 0;
        for (const root of [button.menu.actor, button.menu.box, notch()?._card?.actor]) {
            walk(root, a => {
                if (a.name === 'bms-popup-blurred-widget' ||
                    a.name === 'bms-popup-backgroundgroup' ||
                    a.name === 'bordeaux-specular-bevel')
                    externalPopupActors++;
            });
        }
        expect(externalPopupActors === 0,
            `no blur-my-shell or bordeaux-aura popup overlays attached (count=${externalPopupActors})`);
        await shot('bordeaux-open');

        // 3. Overview: Bordeaux's #panel:overview checked rule must not highlight notch.
        Main.overview.show();
        await wait(900);
        const btnBgOverview = button.get_theme_node().get_background_color();
        expect(btnBgOverview.alpha === 0,
            `overview notch button has no highlight (alpha=${btnBgOverview.alpha})`);
        await shot('bordeaux-overview');
        Main.overview.hide();
        await wait(700);

        // 4. Calendar opens and closes Hippocrene cleanly.
        const clock = Main.panel.statusArea.dateMenu;
        clock.menu.open();
        await wait(700);
        expect(clock.menu.isOpen && !button.menu.isOpen,
            'calendar opens cleanly alongside Bordeaux');
        await shot('bordeaux-calendar');
        clock.menu.close(true);
        await wait(500);

        // 5. Neighbouring indicator in #panelCenter stays inside single liquid shape.
        other = new PanelMenu.Button(0.5, 'Other', true);
        other.add_child(new St.Label({text: 'Other', y_align: Clutter.ActorAlign.CENTER}));
        Main.panel.addToStatusArea('hpqa-compat-other', other, 0, 'center');
        await wait(800);
        expect(centerBox.get_first_child() === notch()._holder &&
            Math.abs(notch()._liquid._notch.width - centerBox.width) < 1,
        'neighbour stays inside single joined liquid notch');
        await shot('bordeaux-neighbour');
        other.destroy();
        other = null;
        await wait(400);

        return result;
    } finally {
        other?.destroy();
        player?.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        Main.overview.hide();
        for (const uuid of enabled.reverse()) {
            if (extension(uuid)?.state === ENABLED)
                Main.extensionManager.disableExtension(uuid);
        }
        if (sheet)
            theme.unload_stylesheet(sheet);
    }
}
