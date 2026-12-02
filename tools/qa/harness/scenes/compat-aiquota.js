// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Compatibility scene for the "far left Joined" top-bar layout with the
// Bordeaux 56 px panel theme, a read-only copy of espial@hamza-gouda (or
// legacy aiquota@hamza-gouda) placed on the left beside the workspace dots
// (panel-position='left'), and Hippocrene joined with the clock in the centre.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const HIPPOCRENE = 'hippocrene@hamza-gouda';
const AIQUOTA_CANDIDATES = ['espial@hamza-gouda', 'aiquota@hamza-gouda'];
const ENABLED = 1;

export default async function ({wait, shot}) {
    const result = {failed: [], panelHeight: 0};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = uuid => Main.extensionManager.lookup(uuid);
    const AIQUOTA = AIQUOTA_CANDIDATES.find(id => Boolean(extension(id))) ?? AIQUOTA_CANDIDATES[0];
    const notch = () => extension(HIPPOCRENE)?.stateObj?._parts?.at(-1) ?? null;

    const themeCss = GLib.getenv('HPQA_THEME_CSS');
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    let sheet = null;
    let dir = null;
    let player = null;
    const enabled = [];
    try {
        expect(Boolean(themeCss), 'HPQA_THEME_CSS provided for AI Quota scene');
        if (themeCss) {
            sheet = Gio.File.new_for_path(themeCss);
            theme.load_stylesheet(sheet);
            await wait(300);
        }
        result.panelHeight = Main.panel.height;
        expect(Main.panel.height >= 54,
            `Bordeaux panel is ~56 px (got ${Main.panel.height})`);

        for (const uuid of [AIQUOTA, HIPPOCRENE]) {
            expect(Boolean(extension(uuid)), `${uuid} is installed in isolated session`);
            if (extension(uuid)) {
                Main.extensionManager.enableExtension(uuid);
                enabled.push(uuid);
                await wait(500);
            }
        }
        await wait(2500);
        for (const uuid of [AIQUOTA, HIPPOCRENE]) {
            expect(extension(uuid)?.state === ENABLED,
                `${uuid} enabled (${extension(uuid)?.error ?? extension(uuid)?.state})`);
        }
        if (extension(AIQUOTA)?.state !== ENABLED || extension(HIPPOCRENE)?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-aiquota-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(3500);

        const aiq = Main.panel.statusArea[AIQUOTA];
        const button = Main.panel.statusArea.hippocrene;
        const clock = Main.panel.statusArea.dateMenu;
        const leftBox = Main.panel._leftBox;
        const centerBox = Main.panel._centerBox;

        expect(Boolean(aiq) && aiq.visible === true, 'AI Quota indicator visible');
        expect(button?.visible === true, 'Hippocrene notch visible');

        const leftChildren = leftBox.get_children();
        const activitiesContainer = Main.panel.statusArea.activities?.container;
        expect(leftChildren[0] === activitiesContainer,
            'activities workspace dots remain first in _leftBox');
        expect(leftChildren[1] === aiq?.container,
            `AI Quota sits immediately after workspace dots in _leftBox (index=${leftChildren.indexOf(aiq?.container)})`);
        expect(!centerBox.get_children().includes(aiq?.container),
            'AI Quota is not inside _centerBox');

        const centerChildren = centerBox.get_children();
        expect(centerChildren.length === 3 &&
            centerChildren[0] === notch()._holder &&
            centerChildren[1] === clock?.container &&
            centerChildren[2] === button?.container,
        `centre box holds [liquid holder, clock, hippocrene] (len=${centerChildren.length})`);
        expect(Math.abs(notch()._liquid._notch.width - centerBox.width) < 1,
            `joined liquid notch covers centre box (${notch()._liquid._notch.width} vs ${centerBox.width})`);

        const centerTheme = centerBox.get_theme_node();
        const centerBg = centerTheme.get_background_color();
        const centerBorderW = centerTheme.get_border_width(St.Side.TOP);
        const centerBorderC = centerTheme.get_border_color(St.Side.TOP);
        expect(centerBg.alpha === 0 && (centerBorderW === 0 || centerBorderC.alpha === 0),
            `#panelCenter has no duplicate capsule (bgAlpha=${centerBg.alpha})`);
        expect(button.get_theme_node().get_background_color().alpha === 0,
            'closed notch button has no highlight');

        await shot('aiquota-closed');

        // Open Hippocrene card
        button.menu.open();
        await wait(1200);
        expect(button.menu.isOpen, 'Hippocrene card opens');
        expect(button.get_theme_node().get_background_color().alpha === 0,
            'open notch button has no burgundy highlight');
        await shot('aiquota-open');

        // Open AI Quota menu and confirm it closes Hippocrene cleanly
        aiq.menu.open();
        await wait(800);
        expect(aiq.menu.isOpen && !button.menu.isOpen,
            'AI Quota menu opens and closes Hippocrene card cleanly');
        await shot('aiquota-menu');
        aiq.menu.close(true);
        await wait(400);

        // Disable Hippocrene: AI Quota remains on the left and clock stays in centre
        Main.extensionManager.disableExtension(HIPPOCRENE);
        await wait(500);
        expect(Main.panel.statusArea.hippocrene === undefined &&
            !centerBox.has_style_class_name('hippocrene-joined'),
        'Hippocrene cleans up completely on disable');
        expect(leftBox.get_children().includes(aiq?.container),
            'AI Quota stays in _leftBox after Hippocrene disables');
        expect(centerBox.get_children().includes(clock?.container),
            'clock stays cleanly in _centerBox after Hippocrene disables');

        return result;
    } finally {
        player?.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        for (const uuid of enabled.reverse()) {
            if (extension(uuid)?.state === ENABLED)
                Main.extensionManager.disableExtension(uuid);
        }
        if (sheet)
            theme.unload_stylesheet(sheet);
    }
}
