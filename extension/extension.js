// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';

import {Artwork} from './lib/artwork.js';
import {GnomeMediaHider} from './lib/gnomeMedia.js';
import {Levels} from './lib/levels.js';
import {Mixer} from './lib/mixer.js';
import {MprisWatcher} from './lib/mpris.js';
import {Notch} from './lib/notch.js';
import {NowPlaying} from './lib/nowPlaying.js';
import {Sources} from './lib/sources.js';

// The largest size a cover is shown at, so nothing bigger is kept in memory.
const COVER_SIZE = 184;

/** Lazily loads Spotify modules only once the owner enables Spotify integration. */
class SpotifyHost {
    constructor({settings}) {
        this._settings = settings;
        this._notch = null;
        this._client = null;
        this._loading = null;
        this._destroyed = false;
        this._sig = settings.connect('changed::spotify-connected', () => this._sync());
    }

    get client() {
        return this._client;
    }

    attach(notch) {
        this._notch = notch;
        this._sync();
    }

    _sync() {
        if (this._destroyed || !this._settings?.get_boolean('spotify-connected'))
            return;
        if (this._client || this._loading)
            return;
        this._loading = Promise.all([
            import('./lib/spotifyClient.js'),
            import('./lib/heartIcon.js'),
        ]).then(([{SpotifyClient}, {HeartIcon}]) => {
            this._loading = null;
            if (this._destroyed || !this._settings?.get_boolean('spotify-connected'))
                return;
            this._client = new SpotifyClient({settings: this._settings});
            this._notch?.setSpotify(this._client, HeartIcon);
        }).catch(e => {
            this._loading = null;
            if (!this._destroyed)
                console.error(e);
        });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._sig && this._settings) {
            this._settings.disconnect(this._sig);
            this._sig = 0;
        }
        this._notch?.setSpotify(null, null);
        this._notch = null;
        this._client?.destroy();
        this._client = null;
        this._loading = null;
        this._settings = null;
    }
}

/**
 * Loads the lyrics modules only while lyrics are switched on. With the setting
 * off, none of them is imported and there is no client, session or timer.
 */
class LyricsHost {
    constructor({settings}) {
        this._settings = settings;
        this._notch = null;
        this._client = null;
        this._loading = false;
        this._destroyed = false;
        // Options for the client. A test points `origin` at a local server.
        this._clientOptions = {};
        this._sig = settings.connect('changed::lyrics-enabled', () => this._sync());
    }

    get client() {
        return this._client;
    }

    attach(notch) {
        this._notch = notch;
        this._sync();
    }

    _enabled() {
        return !this._destroyed && Boolean(this._settings?.get_boolean('lyrics-enabled'));
    }

    _sync() {
        if (this._destroyed)
            return;
        if (!this._enabled()) {
            this._release();
            return;
        }
        if (this._client || this._loading)
            return;
        this._loading = true;
        Promise.all([
            import('./lib/lyrics.js'),
            import('./lib/lyricsLogic.js'),
        ]).then(([{LyricsClient}, {lineIndexAt, lyricSeekUs}]) => {
            this._loading = false;
            if (!this._enabled() || this._client)
                return;
            this._client = new LyricsClient(this._clientOptions);
            this._notch?.setLyrics(this._client, lineIndexAt, lyricSeekUs);
        }).catch(e => {
            this._loading = false;
            if (!this._destroyed)
                console.error(e);
        });
    }

    // The card lets go of the client before it is destroyed.
    _release() {
        const client = this._client;
        this._client = null;
        if (!client)
            return;
        this._notch?.setLyrics(null);
        client.destroy();
    }

    destroy() {
        if (this._destroyed)
            return;
        if (this._sig && this._settings) {
            this._settings.disconnect(this._sig);
            this._sig = 0;
        }
        this._release();
        this._destroyed = true;
        this._notch = null;
        this._settings = null;
    }
}

export default class HippocreneExtension extends Extension {
    enable() {
        // Built from the bottom up and destroyed in reverse, so nothing
        // outlives what it depends on.
        this._parts = [];
        const add = part => {
            this._parts.push(part);
            return part;
        };
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const settings = this.getSettings();
        // Register before Notch so Notch stays at _parts.at(-1) and tears down first.
        add(new GnomeMediaHider({
            settings,
            getSection: () => Main.panel?.statusArea?.dateMenu?._messageList?._mediaSection ?? null,
        }));
        const watcher = add(new MprisWatcher({connection: Gio.DBus.session}));
        const mixer = add(new Mixer({control: getMixerControl()}));
        const sources = add(new Sources({watcher, mixer}));
        const artwork = add(new Artwork());
        const levels = add(new Levels({
            helperPath: this.dir.get_child('bin').get_child('hippocrene-levels').get_path(),
        }));
        const model = add(new NowPlaying({
            sources, mixer, artwork, coverSize: COVER_SIZE * scale,
            network: Gio.NetworkMonitor.get_default(),
        }));
        const spotify = add(new SpotifyHost({settings}));
        const lyrics = add(new LyricsHost({settings}));
        const notch = add(new Notch({model, sources, mixer, levels, settings}));
        spotify.attach(notch);
        lyrics.attach(notch);
        watcher.start();
    }

    disable() {
        const parts = this._parts.reverse();
        this._parts = [];
        for (const part of parts) {
            // One failure must not leave the rest running.
            try {
                part.destroy();
            } catch (e) {
                console.error(e);
            }
        }
    }
}
