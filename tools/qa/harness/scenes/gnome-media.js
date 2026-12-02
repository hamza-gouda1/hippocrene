// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Verifies the optional `hide-gnome-media` setting inside GNOME Shell 46:
// off by default leaves MediaSection visible, toggling on hides it and shows
// the notification-list placeholder even across track changes, toggling off
// restores it without leaving own properties behind, and disabling Hippocrene
// while active restores MediaSection cleanly.

import GLib from 'gi://GLib';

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
    const mediaSection = () => Main.panel.statusArea.dateMenu?._messageList?._mediaSection ?? null;
    const placeholder = () => Main.panel.statusArea.dateMenu?._messageList?._placeholder ?? null;

    let dir = null;
    let player = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-gmedia-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(3000);

        const settings = extension().stateObj.getSettings();
        const section = mediaSection();
        expect(Boolean(section), 'GNOME MediaSection exists');
        expect(settings.get_boolean('hide-gnome-media') === false, 'hide-gnome-media starts false');

        Main.panel.statusArea.dateMenu.menu.open();
        await wait(600);
        expect(section.visible === true, 'GNOME media controls visible while hide-gnome-media is false');
        await shot('gnome-media-visible');

        // Turn on: hides GNOME MediaSection and shows placeholder
        settings.set_boolean('hide-gnome-media', true);
        await wait(400);
        expect(settings.get_boolean('hide-gnome-media') === true, 'hide-gnome-media stayed true on GNOME 46');
        expect(section.visible === false, 'GNOME media controls hidden when enabled');
        expect(placeholder()?.visible === true, 'notification-list placeholder visible when empty');
        await shot('gnome-media-hidden');

        // Track change while hidden must keep GNOME media controls hidden
        player.set('Metadata', song('two', 'Salt Air', 'Hollow Coast', sea));
        await wait(600);
        expect(section.visible === false, 'remains hidden after track change');

        // Turn off: restores visibility and drops own property override
        settings.set_boolean('hide-gnome-media', false);
        await wait(400);
        expect(section.visible === true, 'GNOME media controls restored on toggle off');
        expect(!Object.hasOwn(section, '_shouldShow'), 'no own _shouldShow left on MediaSection after off');

        // Turn back on, then disable extension: must restore automatically
        settings.set_boolean('hide-gnome-media', true);
        await wait(400);
        expect(section.visible === false, 'hidden again before extension disable');
        Main.extensionManager.disableExtension(UUID);
        await wait(500);
        expect(section.visible === true, 'GNOME media controls restored automatically on disable');
        expect(!Object.hasOwn(section, '_shouldShow'), 'no own _shouldShow left on MediaSection after disable');

        Main.panel.statusArea.dateMenu.menu.close(true);
        await wait(300);
        return result;
    } finally {
        Main.panel.statusArea.dateMenu?.menu?.close(true);
        player?.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
    }
}
