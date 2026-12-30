// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Dark/light shell parity scene: tests bright cream/white album art, adaptive
// Morning accents (>= 4.5:1 vs parchment and ivory Play glyph), Arabic RTL
// synced lyrics with diacritics and right-edge indicator bar geometry, Spotify
// Up next queue hoverability/RTL rows, 220ms disclosures, 0 fps pause settle,
// and clean panel restoration on disable.

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, startPlayer} from '../fixtures.js';
import {metadata} from '../support/fakePlayer.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const CLIENT_ID = '0123456789abcdef0123456789abcdef';

const AR_SYNCED = [
    '[00:05.00]في يَوْمي، في نَوْمي',
    '[00:15.00]وَقَلْبي وَروحي',
    '[00:25.00]وَمين غَيْرَك يِداوي جُروحي؟',
    '[00:40.00]أَنا ما أَنْساش دَفا حُضْنَك',
    '[00:55.00]وَطَبْطَبْتَك عَلى قَلْبي',
    '[01:10.00]Glass in the morning light',
    '[01:25.00]Salt on the harbour wall',
    '[01:40.00]كُلّ لَيلَة أَشْتاق لَك أَكْثَر',
    '[01:55.00]Carry me home',
].join('\n');

function _lum(rgb) {
    const ch = v => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
}

function _contrast(a, b) {
    const la = _lum(a);
    const lb = _lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function meta(trackId, title, artist, album, artUrl) {
    return metadata({
        'mpris:trackid': new GLib.Variant('o', trackId),
        'mpris:length': new GLib.Variant('x', 192000000),
        'mpris:artUrl': new GLib.Variant('s', artUrl),
        'xesam:title': new GLib.Variant('s', title),
        'xesam:artist': new GLib.Variant('as', [artist]),
        'xesam:album': new GLib.Variant('s', album),
    });
}

function makeMiniCover(top, bottom) {
    const art = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 64, 64);
    art.fill(top);
    const band = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 64, 26);
    band.fill(bottom);
    band.copy_area(0, 0, 64, 26, art, 0, 38);
    return art.save_to_bufferv('png', [], [])[1];
}

export default async function ({wait, shot}) {
    const result = {failed: [], mode: 'dark'};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);
    const findPart = name => extension()?.stateObj?._parts?.find(
        p => p?.constructor?.name === name) ?? null;

    const themeCss = GLib.getenv('HPQA_THEME_CSS');
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    let sheet = null;
    if (themeCss) {
        sheet = Gio.File.new_for_path(themeCss);
        theme.load_stylesheet(sheet);
        await wait(300);
    }
    let panelFgLum = NaN;
    if (Main.panel?.get_stage?.()) {
        try {
            const c = Main.panel.get_theme_node().get_foreground_color();
            panelFgLum = _lum([c.red, c.green, c.blue]);
        } catch (_e) {
            panelFgLum = NaN;
        }
    }
    const wantLight = (Number.isFinite(panelFgLum) && panelFgLum < 0.35) ||
        St.Settings.get().color_scheme === St.SystemColorScheme?.PREFER_LIGHT;
    result.mode = wantLight ? 'light' : 'dark';

    const coverPngs = [
        makeMiniCover(0x2e1a47ff, 0xf28c6bff),
        makeMiniCover(0xfaf6edff, 0xe8d8a8ff),
        makeMiniCover(0x6b1f2aff, 0xf0c987ff),
    ];

    const server = new Soup.Server();
    server.add_handler(null, (_srv, msg, path) => {
        if (path === '/api/get') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify({
                    instrumental: false,
                    syncedLyrics: AR_SYNCED,
                    plainLyrics: '',
                    duration: 192,
                })));
            return;
        }
        if (path === '/v1/me/library/contains') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode('[false]'));
            return;
        }
        if (path === '/v1/me/player/queue') {
            const queue = [
                {
                    id: 'q0', uri: 'spotify:track:q0', type: 'track',
                    name: 'Jane!', artists: [{name: 'The Long Faces'}],
                    album: {images: [{url: `${origin}/image/0`, width: 64, height: 64}]},
                },
                {
                    id: 'q1', uri: 'spotify:track:q1', type: 'track',
                    name: 'ضوء آخر الليل', artists: [{name: 'شارع البحر'}],
                    album: {images: [{url: `${origin}/image/1`, width: 64, height: 64}]},
                },
                {
                    id: 'q2', uri: 'spotify:track:q2', type: 'track',
                    name: 'Back To Black', artists: [{name: 'Amy Winehouse'}],
                    album: {images: [{url: `${origin}/image/2`, width: 64, height: 64}]},
                },
                {
                    id: 'q3', uri: 'spotify:track:q3', type: 'track',
                    name: 'I Thought I Saw Your Face Today', artists: [{name: 'She & Him'}],
                    album: {images: [{url: `${origin}/image/1`, width: 64, height: 64}]},
                },
            ];
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify({
                    currently_playing: {id: '1111111111111111111111', type: 'track'},
                    queue,
                })));
            return;
        }
        const image = /^\/image\/(\d)$/.exec(path);
        if (image) {
            msg.set_status(200, null);
            msg.set_response('image/png', Soup.MemoryUse.COPY, coverPngs[Number(image[1])]);
            return;
        }
        msg.set_status(404, null);
        msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('{}'));
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    const origin = server.get_uris()[0].to_string().replace(/\/$/, '');

    let dir = null;
    let player = null;
    let http = null;
    let auth = null;
    let coverArtwork = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        const notch = findPart('Notch');
        const lyricsHost = findPart('LyricsHost');
        const spotifyHost = findPart('SpotifyHost');
        const settings = lyricsHost?._settings;
        expect(Boolean(notch && lyricsHost && spotifyHost && settings),
            'Notch, LyricsHost, SpotifyHost, and settings available');
        if (!notch || !lyricsHost || !spotifyHost || !settings)
            return result;

        // Wire mock lyrics & Spotify before opening card.
        lyricsHost._clientOptions = {origin};
        settings.set_boolean('lyrics-enabled', true);
        settings.set_string('spotify-client-id', CLIENT_ID);
        settings.set_boolean('spotify-connected', true);
        for (let i = 0; i < 60 && (!lyricsHost.client || !spotifyHost.client); i++)
            await wait(30);
        const spotify = spotifyHost.client;
        expect(Boolean(lyricsHost.client && spotify), 'lyrics and spotify clients loaded');
        if (!lyricsHost.client || !spotify)
            return result;

        const extUri = GLib.filename_to_uri(extension().dir.get_path(), null);
        const {SpotifyAuth, createHttpClient} = await import(`${extUri}/lib/spotifyAuth.js`);
        const {SpotifySecretStore} = await import(`${extUri}/lib/spotifySecret.js`);
        const {Artwork} = await import(`${extUri}/lib/artwork.js`);
        const fakeSecret = new SpotifySecretStore({
            async store() {
                return true;
            },
            async lookup() {
                return JSON.stringify({
                    accessToken: 'qa_access_token',
                    refreshToken: 'qa_refresh_token',
                    expiresAtMs: Date.now() + 3600000,
                });
            },
            async clear() {
                return true;
            },
        });
        http = createHttpClient({allowedOrigins: [origin], timeoutMs: 2000});
        auth = new SpotifyAuth({
            secretStore: fakeSecret,
            http,
            accountsOrigin: origin,
            allowedOrigins: [origin],
        });
        spotify._ownsTransport = false;
        spotify._secretStore = fakeSecret;
        spotify._http = http;
        spotify._auth = auth;
        spotify._apiOrigin = origin;
        coverArtwork = new Artwork({
            isAllowedAddress: () => true,
            inlinePixels: 320 * 320,
            palette: false,
            cacheLimit: 0,
        });
        spotify._imageOrigins = [origin];
        spotify._coverArtwork = coverArtwork;
        spotify._ownsCoverArtwork = false;
        settings.set_uint64('spotify-auth-rev', 1);

        dir = GLib.Dir.make_tmp('hpqa-light-XXXXXX');
        // Bright white/cream album cover to stress-test Morning scrims & accent contrast.
        const cream = makeCover(`${dir}/cream.png`, 0xfaf6edff, 0xfff9e6ff);
        player = await startPlayer(
            meta('/com/spotify/track/1111111111111111111111', 'معايا', 'Bahaa Sultan', 'معايا', cream),
            {name: 'org.mpris.MediaPlayer2.spotify', identity: 'Spotify', entry: 'spotify'}
        );
        await wait(2200);
        player.seeked(28000000);
        await wait(300);

        const button = Main.panel.statusArea.hippocrene;
        const card = notch._card;
        expect(button?.visible === true, 'player visible in top bar');

        // Verify shell mode detection & top-bar clock ink parity.
        expect(notch._isLight === wantLight,
            `notch theme detection matches shell (${notch._isLight} vs ${wantLight})`);
        expect(card.actor.has_style_class_name('hippocrene-light') === wantLight,
            `card hippocrene-light class matches mode (${wantLight})`);
        expect(notch._liquid._light === wantLight,
            `liquid shader light uniform matches mode (${wantLight})`);
        const clockLabel = Main.panel.statusArea.dateMenu?._clockDisplay ??
            Main.panel.statusArea.dateMenu?.container;
        if (clockLabel?.get_stage?.()) {
            const c = clockLabel.get_theme_node().get_foreground_color();
            const clockLum = _lum([c.red, c.green, c.blue]);
            result.clockLum = Math.round(clockLum * 1000) / 1000;
            if (wantLight)
                expect(clockLum < 0.10, `light clock ink is dark (${result.clockLum})`);
            else
                expect(clockLum > 0.65, `dark clock ink is light (${result.clockLum})`);
        }

        // Open card with bright cover and verify accent contrast.
        button.menu.open();
        await wait(1200);
        const playBg = card._play.get_theme_node().get_background_color();
        const playRgb = [playBg.red, playBg.green, playBg.blue];
        result.playBg = playRgb;
        if (wantLight) {
            const vsParchment = _contrast(playRgb, [0xf2, 0xed, 0xe6]);
            const vsIvory = _contrast(playRgb, [0xff, 0xf7, 0xf2]);
            result.playContrast = {
                vsParchment: Math.round(vsParchment * 100) / 100,
                vsIvory: Math.round(vsIvory * 100) / 100,
            };
            expect(vsParchment >= 4.5 && vsIvory >= 4.5,
                `bright-cover Morning Play accent meets 4.5:1 (parchment=${vsParchment.toFixed(2)}, ivory=${vsIvory.toFixed(2)})`);
        }
        await shot('open-bright');

        // Open Arabic RTL synced lyrics drawer & assert right-edge accent bar geometry.
        card._lyricsToggle.emit('clicked', 0);
        await wait(900);
        player.seeked(28000000);
        await wait(700);
        expect(card._lyricsOpen && card._lyricsLines.length === 9,
            `Arabic lyrics drawer opened with 9 lines (${card._lyricsLines.length})`);
        const idx = 2;
        const row = card._lyricsRows[idx];
        const line = card._lyricsLines[idx];
        const bar = card._lyricsBars[idx];
        expect(card._lyricsCurrent === idx && row && line && bar,
            `active Arabic line with diacritics highlighted (current=${card._lyricsCurrent})`);
        expect(line.get_text_direction() === Clutter.TextDirection.RTL &&
            line.clutter_text.line_alignment === Pango.Alignment.RIGHT,
        'active Arabic line is RTL and right-aligned');
        const inactiveLine = card._lyricsLines[0];
        if (line && inactiveLine) {
            const ac = line.get_theme_node().get_foreground_color();
            const ic = inactiveLine.get_theme_node().get_foreground_color();
            const activeLum = _lum([ac.red, ac.green, ac.blue]);
            const inactiveLum = _lum([ic.red, ic.green, ic.blue]);
            result.lyricsInk = {
                active: [ac.red, ac.green, ac.blue],
                inactive: [ic.red, ic.green, ic.blue],
                activeLum: Math.round(activeLum * 1000) / 1000,
                inactiveLum: Math.round(inactiveLum * 1000) / 1000,
            };
            if (wantLight) {
                expect(activeLum < 0.03 && activeLum < inactiveLum,
                    `Morning active lyric ink (#${ac.red.toString(16)}${ac.green.toString(16)}${ac.blue.toString(16)}) beats inactive (${result.lyricsInk.activeLum} vs ${result.lyricsInk.inactiveLum})`);
            } else {
                expect(activeLum > 0.80 && activeLum > inactiveLum,
                    `dark active lyric ink brighter than inactive (${result.lyricsInk.activeLum} vs ${result.lyricsInk.inactiveLum})`);
            }
        }
        if (row && line && bar) {
            const [rx, ry] = row.get_transformed_position();
            const [rw, rh] = row.get_transformed_size();
            const [lx] = line.get_transformed_position();
            const [lw] = line.get_transformed_size();
            const [bx, by] = bar.get_transformed_position();
            const [bw, bh] = bar.get_transformed_size();
            const [sx] = card._lyricsScroll.get_transformed_position();
            const [sw] = card._lyricsScroll.get_transformed_size();
            const gap = bx - (lx + lw);
            const rightClear = (sx + sw) - (bx + bw);
            result.arabicBar = {
                gap: Math.round(gap * 10) / 10,
                rightClear: Math.round(rightClear * 10) / 10,
                barWidth: Math.round(bw * 10) / 10,
                barHeight: Math.round(bh * 10) / 10,
                rowHeight: Math.round(rh * 10) / 10,
                inRowX: bx >= rx - 0.5 && bx + bw <= rx + rw + 0.5,
                inRowY: by >= ry - 0.5 && by + bh <= ry + rh + 0.5,
            };
            expect(bar.opacity === 255 && bw >= 2 && bw <= 4,
                `active RTL bar is visible and crisp (${bw}px, op=${bar.opacity})`);
            expect(gap >= 10, `RTL bar clears Arabic glyphs/diacritics (${gap.toFixed(1)}px)`);
            expect(rightClear >= 10, `RTL bar clears overlay scrollbar (${rightClear.toFixed(1)}px)`);
            expect(by >= ry - 0.5 && by + bh <= ry + rh + 0.5,
                `RTL bar stays vertically balanced inside row (${by}..${by + bh} in ${ry}..${ry + rh})`);
        }
        const liqH = notch._liquid?._card?.height ?? 0;
        const cardH = card.actor.get_transformed_size()[1];
        expect(Math.abs(liqH - cardH) <= 2,
            `liquid surrounds Arabic lyrics drawer (${liqH} vs ${cardH})`);
        await shot('arabic-lyrics');

        // Open Spotify Up next queue drawer & verify read-only hoverable rows + RTL row.
        card._queueToggle.emit('clicked', 0);
        await wait(900);
        const queueRows = card._queueBox.get_children();
        expect(card._queueOpen && !card._lyricsOpen && queueRows.length === 4,
            `Up next queue opened with 4 rows (${queueRows.length})`);
        expect(queueRows.every(r => !(r instanceof St.Button) && r.track_hover === true),
            'queue rows are non-button and support hover');
        const [, arSub] = queueRows[1].get_child_at_index(1).get_children();
        expect(arSub && arSub.y + arSub.height <= arSub.get_parent().height + 0.5,
            'Arabic queue subtitle is not clipped');
        await shot('spotify-queue');

        // Close queue and test Speakers output picker when present.
        card._queueToggle.emit('clicked', 0);
        await wait(600);
        if (card._outputRow?.visible && card._outputButton?.reactive) {
            card._outputButton.emit('clicked', 0);
            await wait(600);
            await shot('outputs-open');
            card._outputButton.emit('clicked', 0);
            await wait(500);
        }

        // Pause + close -> 0 fps idle settle.
        player.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
        button.menu.close(true);
        await wait(2500);
        expect(!notch._liquid._timeline.is_playing() && notch._liquid._timerId === 0,
            'paused closed card settles to 0 fps');

        // Disable cleanly removes .hippocrene-light & .hippocrene-joined from #panelCenter.
        Main.extensionManager.disableExtension(UUID);
        await wait(600);
        expect(!Main.panel._centerBox.has_style_class_name('hippocrene-light') &&
            !Main.panel._centerBox.has_style_class_name('hippocrene-joined'),
        'disable removes hippocrene-light and hippocrene-joined from #panelCenter');

        return result;
    } finally {
        try {
            if (extension()?.state === ENABLED)
                Main.extensionManager.disableExtension(UUID);
        } catch (_e) {
            // Already disabled.
        }
        await wait(300);
        auth?.destroy();
        http?.destroy();
        coverArtwork?.destroy();
        player?.release();
        player?.connection?.close_sync(null);
        server.disconnect();
        if (sheet)
            theme.unload_stylesheet(sheet);
        if (dir)
            GLib.spawn_sync(null, ['rm', '-rf', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
