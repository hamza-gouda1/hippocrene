// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Isolated Spotify integration scene: logged-out invisibility, logged-in Like
// heart + burst, collapsed-by-default Up next queue inside the liquid card,
// hiding on ads/episodes/non-Spotify players, 403 undo with working playback
// controls, closed-card zero network work, and logout wipe.

import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, startPlayer} from '../fixtures.js';
import {metadata} from '../support/fakePlayer.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const CLIENT_ID = '0123456789abcdef0123456789abcdef';

function spotifyMeta(trackPath, title, artist, artUrl) {
    return metadata({
        'mpris:trackid': new GLib.Variant('o', trackPath),
        'mpris:length': new GLib.Variant('x', 214000000),
        'mpris:artUrl': new GLib.Variant('s', artUrl),
        'xesam:title': new GLib.Variant('s', title),
        'xesam:artist': new GLib.Variant('as', [artist]),
    });
}

export default async function ({wait, shot}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);
    const findPart = name => extension()?.stateObj?._parts?.find(
        p => p?.constructor?.name === name) ?? null;

    const requests = [];
    let containsResp = [false];
    let likeStatus = 200;
    const server = new Soup.Server();
    server.add_handler(null, (_srv, msg, path) => {
        const method = msg.get_method();
        requests.push({method, path});
        if (path === '/v1/me/library/contains') {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify(containsResp)));
            return;
        }
        if (path === '/v1/me/library') {
            msg.set_status(likeStatus, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(likeStatus === 200 ? '{}' : '{"error":{"status":403,"message":"Forbidden"}}'));
            return;
        }
        if (path === '/v1/me/player/queue') {
            const queue = Array.from({length: 14}, (_, i) => ({
                id: `q${i}`,
                uri: `spotify:track:q${i}`,
                type: 'track',
                name: i === 2 ? 'ضوء آخر الليل' : `Upcoming Track ${i + 1}`,
                artists: [{name: i === 2 ? 'شارع البحر' : `Artist ${i + 1}`}],
            }));
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify({queue})));
            return;
        }
        msg.set_status(404, null);
        msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('{}'));
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    const origin = server.get_uris()[0].to_string().replace(/\/$/, '');

    let dir = null;
    let spotifyPlayer = null;
    let vlcPlayer = null;
    let http = null;
    let auth = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        const notch = findPart('Notch');
        const host = findPart('SpotifyHost');
        const settings = host?._settings ?? extension()?.stateObj?.getSettings?.();
        expect(Boolean(notch && host && settings), 'Notch and SpotifyHost constructed');
        if (!notch || !host || !settings)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-spotify-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        const wine = makeCover(`${dir}/wine.png`, 0x9e2a47ff, 0xf0c987ff);

        spotifyPlayer = await startPlayer(
            spotifyMeta('/com/spotify/track/1111111111111111111111', 'Glass Harbour', 'Hollow Coast', sea),
            {name: 'org.mpris.MediaPlayer2.spotify', identity: 'Spotify', entry: 'spotify'});
        await wait(2000);

        const button = Main.panel.statusArea.hippocrene;
        const card = notch._card;
        expect(button?.visible === true, 'Spotify player appears in top bar');

        // 1. Logged out: zero Spotify client, zero transport, zero Spotify Card UI actors
        button.menu.open();
        await wait(900);
        expect(host.client === null && card._likeWrap === null && card._queueDrawer === null &&
            !card._footerRow.visible,
        'logged out loads no Spotify client and constructs zero Spotify card UI actors');
        expect(requests.length === 0, 'logged out fires zero requests');
        button.menu.close(true);
        await wait(700);

        // 2. Enable spotify-connected while closed, wait for lazy SpotifyHost client, wire fake transport
        settings.set_string('spotify-client-id', CLIENT_ID);
        settings.set_boolean('spotify-connected', true);
        for (let i = 0; i < 20 && !host.client; i++)
            await wait(30);
        const spotify = host.client;
        expect(Boolean(spotify), 'SpotifyHost lazily creates SpotifyClient when connected');
        if (!spotify)
            return result;
        expect(spotify._http === null && spotify._secretStore === null && requests.length === 0,
            'closed card triggers zero transport or requests after connect');

        const extUri = GLib.filename_to_uri(extension().dir.get_path(), null);
        const {SpotifyAuth, createHttpClient} = await import(`${extUri}/lib/spotifyAuth.js`);
        const {SpotifySecretStore} = await import(`${extUri}/lib/spotifySecret.js`);
        let fakeStored = JSON.stringify({
            accessToken: 'qa_access_token',
            refreshToken: 'qa_refresh_token',
            expiresAtMs: Date.now() + 3600000,
        });
        const fakeSecret = new SpotifySecretStore({
            async store(v) {
                fakeStored = v;
                return true;
            },
            async lookup() {
                return fakeStored;
            },
            async clear() {
                fakeStored = null;
                return true;
            },
        });
        http = createHttpClient({allowedOrigins: [origin], timeoutMs: 2000});
        auth = new SpotifyAuth({
            secretStore: fakeSecret,
            http,
            accountsOrigin: origin,
            allowedOrigins: [origin],
            callbackTimeoutMs: 2000,
        });
        spotify._ownsTransport = false;
        spotify._secretStore = fakeSecret;
        spotify._http = http;
        spotify._auth = auth;
        spotify._apiOrigin = origin;
        settings.set_uint64('spotify-auth-rev', 1);

        // Open card -> checks Like only, queue stays collapsed
        requests.length = 0;
        button.menu.open();
        await wait(900);
        expect(card._likeWrap.visible && card._queueToggle.visible && card._footerRow.visible,
            'logged-in Spotify track reveals heart and Up next toggle');
        expect(!card._queueOpen && !card._queueDrawer.visible && spotify.liked === false,
            'queue stays closed by default and Like state loaded');
        expect(requests.some(r => r.path === '/v1/me/library/contains') &&
            !requests.some(r => r.path === '/v1/me/player/queue'),
        'opening card queries contains only, not queue');
        await shot('spotify-card');

        // 3. Click Like -> optimistic fill + spark burst -> settles to 0 fps
        card._like.emit('clicked', 0);
        expect(spotify.liked === true && card._heartIcon._liked === true,
            'Like heart updates immediately on click');
        await wait(110);
        expect(card._likeSparks.some(sp => sp.visible), 'Like burst sparks animate outward');
        await shot('spotify-like-burst');
        await wait(700);
        expect(card._likeSparks.every(sp => !sp.visible) &&
            requests.some(r => r.method === 'PUT' && r.path === '/v1/me/library'),
        'Like burst settles cleanly with all sparks hidden and PUT recorded');

        // 4. Expand Up next queue -> shows bounded read-only items inside liquid
        requests.length = 0;
        card._queueToggle.emit('clicked', 0);
        await wait(800);
        const queueRows = card._queueBox.get_children();
        expect(card._queueOpen && card._queueDrawer.visible && queueRows.length === 12,
            `queue opens with 12 read-only items (${queueRows.length})`);
        expect(queueRows.every(r => !(r instanceof St.Button)),
            'queue rows are non-interactive read-only rows');
        expect(requests.some(r => r.path === '/v1/me/player/queue'),
            'expanding Up next queries /v1/me/player/queue');
        const liqCard = notch._liquid?._card;
        const cardSize = card.actor.get_transformed_size();
        expect(liqCard && Math.abs(liqCard.height - cardSize[1]) <= 2,
            `liquid expands cleanly around open queue (${liqCard?.height} vs ${cardSize[1]})`);
        await shot('spotify-queue-open');

        // 5. Hiding on advert, episode, and non-Spotify player
        spotifyPlayer.set('Metadata', spotifyMeta(
            '/com/spotify/ad/1111111111111111111111', 'Spotify Ad', 'Sponsor', wine));
        await wait(450);
        expect(!card._likeWrap.visible && !card._queueToggle.visible && !card._queueOpen,
            'Spotify advert hides heart and queue');
        await shot('spotify-hidden-ad');

        spotifyPlayer.set('Metadata', spotifyMeta(
            '/com/spotify/episode/1111111111111111111111', 'Morning Episode', 'Podcast', wine));
        await wait(350);
        expect(!card._likeWrap.visible && !card._queueToggle.visible,
            'Spotify podcast episode hides heart and queue');

        vlcPlayer = await startPlayer(
            spotifyMeta('/org/mpris/MediaPlayer2/Track/1', 'Movie Clip', 'VLC', wine),
            {name: 'org.mpris.MediaPlayer2.vlc', identity: 'VLC', entry: 'vlc'});
        await wait(600);
        const sources = findPart('Sources');
        sources.select('media:org.mpris.MediaPlayer2.vlc');
        await wait(450);
        expect(!card._likeWrap.visible && !card._queueToggle.visible && card._footer.visible,
            'non-Spotify player hides Spotify UI while keeping app switcher');

        // Open & close multi-app drawer must preserve Spotify updates afterwards.
        card._footer.emit('clicked', 0);
        await wait(400);
        card._footer.emit('clicked', 0);
        await wait(350);

        // 6. Switch back to valid Spotify track and verify 403 Like undo + working playback
        containsResp = [true];
        sources.select('media:org.mpris.MediaPlayer2.spotify');
        spotifyPlayer.set('Metadata', spotifyMeta(
            '/com/spotify/track/2222222222222222222222', 'Cellar Light', 'Marble Arcade', sea));
        await wait(700);
        expect(card._likeWrap.visible && spotify.liked === true, 'second Spotify track re-shows Like');

        likeStatus = 403;
        const callsBefore = spotifyPlayer.calls.length;
        card._like.emit('clicked', 0);
        await wait(400);
        expect(spotify.liked === true && card._spotifyStatus.visible,
            '403 reverts Like cleanly and surfaces subtle status message');
        card._play.emit('clicked', 0);
        card._next.emit('clicked', 0);
        await wait(250);
        const methods = spotifyPlayer.calls.slice(callsBefore).map(c => c.method);
        expect(methods.includes('PlayPause') && methods.includes('Next'),
            `normal playback controls stay functional on Spotify error (${methods.join(',')})`);

        // 7. Closing card stops queue/requests; logout wipes state
        button.menu.close(true);
        await wait(700);
        const hitsAtClose = requests.length;
        spotifyPlayer.set('Metadata', spotifyMeta(
            '/com/spotify/track/3333333333333333333333', 'Paper Lanterns', 'Tin Parade', wine));
        await wait(350);
        expect(requests.length === hitsAtClose, 'closed card performs zero Spotify API requests');

        settings.set_boolean('spotify-connected', false);
        settings.set_uint64('spotify-auth-rev', 2);
        await wait(100);
        expect(!spotify.available && spotify.liked === null && spotify.queue.length === 0,
            'logout wipes Spotify client state cleanly');
    } finally {
        try {
            Main.extensionManager.disableExtension(UUID);
        } catch (_e) {
            // Already disabled.
        }
        await wait(400);
        auth?.destroy();
        http?.destroy();
        vlcPlayer?.release();
        vlcPlayer?.connection?.close_sync(null);
        spotifyPlayer?.release();
        spotifyPlayer?.connection?.close_sync(null);
        server.disconnect();
        if (dir)
            GLib.spawn_command_line_sync(`rm -rf -- ${GLib.shell_quote(dir)}`);
    }
    return result;
}
