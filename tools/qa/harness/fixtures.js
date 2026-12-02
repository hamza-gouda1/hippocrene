// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {FakePlayer, defaultPlayer, defaultRoot, metadata} from './support/fakePlayer.js';

/** Saves a two-colour cover and returns its file: URI. */
export function makeCover(path, top, bottom) {
    const cover = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 600, 600);
    cover.fill(top);
    const half = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 600, 250);
    half.fill(bottom);
    half.copy_area(0, 0, 600, 250, cover, 0, 350);
    cover.savev(path, 'png', [], []);
    return GLib.filename_to_uri(path, null);
}

export function song(id, title, artist, artUrl) {
    return metadata({
        'mpris:trackid': new GLib.Variant('o', `/qa/${id}`),
        'mpris:length': new GLib.Variant('x', 214000000),
        'mpris:artUrl': new GLib.Variant('s', artUrl),
        'xesam:title': new GLib.Variant('s', title),
        'xesam:artist': new GLib.Variant('as', [artist]),
    });
}

/** A made-up player on its own connection, halfway through `track`. */
export async function startPlayer(track, {
    name = 'org.mpris.MediaPlayer2.qa',
    identity = 'Music',
    entry = '',
} = {}) {
    const connection = Gio.DBusConnection.new_for_address_sync(
        GLib.getenv('DBUS_SESSION_BUS_ADDRESS'),
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
        Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
    const root = {...defaultRoot(), Identity: new GLib.Variant('s', identity)};
    if (entry)
        root.DesktopEntry = new GLib.Variant('s', entry);
    const player = new FakePlayer({
        connection,
        name,
        root,
        player: {
            ...defaultPlayer(),
            PlaybackStatus: new GLib.Variant('s', 'Playing'),
            Position: new GLib.Variant('x', 107000000),
            Metadata: track,
        },
    });
    player.export();
    await player.own();
    return player;
}
