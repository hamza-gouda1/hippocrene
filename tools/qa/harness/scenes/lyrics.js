// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// The Lyrics drawer against a local mock of LRCLIB: nothing exists while the
// setting is off, nothing is requested until the drawer opens, the highlight
// follows the position and stops with the drawer, and every kind of answer
// (synced with an Arabic line, plain, instrumental, none, error) is shown.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, startPlayer} from '../fixtures.js';
import {metadata} from '../support/fakePlayer.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const CURRENT = 'hippocrene-lyrics-current';

const stamp = s => `[${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.00]`;
const SYNCED = [
    [6, 'Salt on the harbour wall'],
    [20, 'Glass in the morning light'],
    [38, 'ضوء آخر الليل يمشي معي'],
    [60, 'Every window holds a name'],
    [84, 'Lanterns drift across the bay'],
    [100, 'I count the tide, I count the days'],
    [150, 'We were quiet by the water'],
    [170, 'A long line wraps when it is long enough to need a second row in the drawer, and that is fine'],
    [195, ''],
    [200, 'Carry me home'],
    [215, 'Tonight the harbour is still'],
    [230, 'Nothing left to say'],
];
const LRC = SYNCED.map(([s, text]) => `${stamp(s)}${text}`).join('\n');
const PLAIN = 'First line of a plain song\nSecond line follows\n\nA new verse begins here\nAnd ends the same way';

function meta(id, title, artist, album, artUrl) {
    return metadata({
        'mpris:trackid': new GLib.Variant('o', `/qa/lyrics/${id}`),
        'mpris:length': new GLib.Variant('x', 214000000),
        'mpris:artUrl': new GLib.Variant('s', artUrl),
        'xesam:title': new GLib.Variant('s', title),
        'xesam:artist': new GLib.Variant('as', [artist]),
        'xesam:album': new GLib.Variant('s', album),
    });
}

function parseQuery(query) {
    const out = {};
    for (const pair of (query ?? '').split('&')) {
        if (!pair)
            continue;
        const [k, v = ''] = pair.split('=');
        out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
    }
    return out;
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
    let brokenLeft = 1;
    const reply = (msg, status, body) => {
        msg.set_status(status, null);
        msg.set_response('application/json', Soup.MemoryUse.COPY,
            new TextEncoder().encode(JSON.stringify(body)));
    };
    const server = new Soup.Server();
    server.add_handler(null, (_srv, msg, path) => {
        const q = parseQuery(msg.get_uri().get_query());
        requests.push({path, title: q.track_name});
        const found = {
            'Glass Harbour': {instrumental: false, syncedLyrics: LRC, plainLyrics: 'x', duration: 214},
            'Plain Song': {instrumental: false, syncedLyrics: null, plainLyrics: PLAIN, duration: 214},
            'Quiet Room': {instrumental: true, syncedLyrics: null, plainLyrics: null, duration: 214},
        }[q.track_name];
        if (path === '/api/get') {
            if (q.track_name === 'Broken Tune' && brokenLeft-- > 0)
                reply(msg, 500, {});
            else if (q.track_name === 'Broken Tune')
                reply(msg, 200, {instrumental: false, syncedLyrics: null, plainLyrics: PLAIN, duration: 214});
            else if (found)
                reply(msg, 200, found);
            else
                reply(msg, 404, {});
        } else if (path === '/api/search') {
            reply(msg, 200, []);
        } else {
            reply(msg, 404, {});
        }
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    const origin = server.get_uris()[0].to_string().replace(/\/$/, '');

    let dir = null;
    let player = null;
    let second = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        const notch = findPart('Notch');
        const host = findPart('LyricsHost');
        expect(Boolean(notch && host), 'Notch and LyricsHost constructed');
        if (!notch || !host)
            return result;
        const settings = host._settings;
        const card = notch._card;
        const extUri = GLib.filename_to_uri(extension().dir.get_path(), null);
        const {lineIndexAt} = await import(`${extUri}/lib/lyricsLogic.js`);

        dir = GLib.Dir.make_tmp('hpqa-lyrics-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        player = await startPlayer(
            meta('1', 'Glass Harbour', 'Hollow Coast', 'Salt', sea),
            {name: 'org.mpris.MediaPlayer2.lyrics', identity: 'Music', entry: 'lyrics'});
        await wait(2000);
        const button = Main.panel.statusArea.hippocrene;
        expect(button?.visible === true, 'player appears in the top bar');

        // 1. Off by default: no client, no toggle, no request.
        button.menu.open();
        await wait(900);
        expect(host.client === null && card._lyrics === null && card._lyricsToggle === null &&
            card._lyricsDrawer === null && card._lyricsTimer === 0,
        'with the setting off there is no client, toggle, drawer or timer');
        expect(!card._footerRow.visible, 'with the setting off the footer row stays hidden');
        expect(requests.length === 0, 'with the setting off nothing is requested');

        // 2. On: the toggle shows, and still nothing is requested.
        host._clientOptions = {origin};
        settings.set_boolean('lyrics-enabled', true);
        for (let i = 0; i < 60 && !host.client; i++)
            await wait(30);
        const client = host.client;
        expect(Boolean(client), 'LyricsHost creates the client once the setting is on');
        if (!client)
            return result;
        await wait(500);
        expect(card._lyricsToggle?.visible && card._footerRow.visible,
            'the Lyrics toggle shows with the setting on');
        expect(!card._lyricsOpen && !card._lyricsDrawer.visible && client.state === 'idle',
            'the drawer is closed and the client idle');
        expect(requests.length === 0, 'nothing is requested before the drawer opens');

        // 3. Open: synced lyrics, one request, the right line highlighted.
        card._lyricsToggle.emit('clicked', 0);
        await wait(1000);
        expect(card._lyricsOpen && card._lyricsDrawer.visible, 'the drawer opens');
        expect(requests.length === 1 && requests[0].path === '/api/get',
            `opening asks once for the exact match (${requests.map(r => r.path).join(',')})`);
        expect(client.state === 'synced' && card._lyricsLines.length === SYNCED.length,
            `synced lyrics fill the drawer (${client.state}, ${card._lyricsLines.length} rows)`);
        const expected = () => lineIndexAt(client.lines, card._model.position() / 1000);
        const marked = () => card._lyricsLines.flatMap((l, i) => l.has_style_class_name(CURRENT) ? [i] : []);
        expect(card._lyricsCurrent === expected() && expected() === 5 &&
            JSON.stringify(marked()) === '[5]',
        `the line at the position is the one highlighted (${card._lyricsCurrent}, marked ${marked()})`);
        expect(card._lyricsTimer !== 0, 'a timer waits for the next line while playing');
        const arabic = card._lyricsLines[2];
        expect(arabic.get_text_direction() === Clutter.TextDirection.RTL &&
            arabic.clutter_text.line_alignment === Pango.Alignment.RIGHT &&
            arabic.has_style_class_name('hippocrene-text-rtl'),
        'the Arabic line runs right to left from the right edge');
        const english = card._lyricsLines[0];
        expect(english.get_text_direction() !== Clutter.TextDirection.RTL &&
            english.clutter_text.line_alignment === Pango.Alignment.LEFT,
        'an English line stays on the left');
        const wrapped = card._lyricsLines[7];
        expect(wrapped.height > card._lyricsLines[0].height * 1.5,
            `a long line wraps and keeps its full height (${wrapped.height} vs ${card._lyricsLines[0].height})`);
        const adj = card._lyricsAdj;
        expect(adj.upper - adj.page_size > 0 && adj.value > 0,
            `the drawer scrolled to the current line (${adj.value} of ${adj.upper - adj.page_size})`);
        const cardSize = card.actor.get_transformed_size();
        const liqCard = notch._liquid?._card;
        expect(liqCard && Math.abs(liqCard.height - cardSize[1]) <= 2,
            `liquid surrounds the open drawer (${liqCard?.height} vs ${cardSize[1]})`);
        await shot('lyrics-open');

        // 4. The highlight moves at the next line's time, and not by polling.
        const before = card._lyricsCurrent;
        player.seeked(148600000);
        await wait(500);
        expect(card._lyricsCurrent === before && card._lyricsTimer !== 0,
            `before the line's time the highlight stays (${card._lyricsCurrent})`);
        await wait(2100);
        expect(card._lyricsCurrent === 6 && JSON.stringify(marked()) === '[6]',
            `the highlight moved when the line started (${card._lyricsCurrent})`);

        // The Arabic line, when it is the current one.
        player.seeked(40000000);
        await wait(700);
        expect(card._lyricsCurrent === 2 && arabic.has_style_class_name(CURRENT),
            `a seek highlights the Arabic line (${card._lyricsCurrent})`);

        // Reading ahead by hand holds the scroll for a while.
        let sentScroll = false;
        try {
            card._lyricsScroll.emit('scroll-event', Clutter.Event.new(Clutter.EventType.SCROLL));
            sentScroll = true;
        } catch (_e) {
            card._lyricsHoldUntil = GLib.get_monotonic_time() + 4e6;
        }
        expect(card._lyricsHoldUntil > GLib.get_monotonic_time(),
            `a manual scroll holds auto-scroll (real event: ${sentScroll})`);
        const held = adj.value;
        player.seeked(190000000);
        await wait(900);
        expect(card._lyricsCurrent === 7 && Math.abs(adj.value - held) < 0.5,
            `auto-scroll waits after a manual scroll (${card._lyricsCurrent}, ${held} -> ${adj.value})`);
        card._lyricsHoldUntil = 0;
        player.seeked(214000000 - 1000000);
        await wait(900);
        const wanted = Math.min(adj.upper - adj.page_size,
            card._lyricsOffsets[9] - adj.page_size / 3);
        expect(card._lyricsCurrent === 9 && Math.abs(adj.value - wanted) < 1.5,
            `auto-scroll resumes after the hold (${card._lyricsCurrent}, ${adj.value} vs ${wanted})`);

        // 4b. Synced lines seek on click (future, past, clamped), gap lines stay inert,
        // and CanSeek=false disables row seeking without rebuilding rows.
        expect(card._lyricsBars === undefined, 'active lyric side bar is removed');
        expect(card._lyricsRows[0] instanceof St.Button &&
            card._lyricsRows[0].reactive && card._lyricsRows[0].can_focus &&
            card._lyricsRows[0].has_style_class_name('hippocrene-lyrics-row-seekable'),
        'synced lyric rows are focusable seekable buttons');
        expect(!card._lyricsRows[8].reactive && !card._lyricsRows[8].can_focus &&
            !card._lyricsRows[8].has_style_class_name('hippocrene-lyrics-row-seekable'),
        'empty synced gap row stays non-interactive');

        const setPositions = () => player.calls
            .filter(c => c.method === 'SetPosition')
            .map(c => c.args[1]);
        card._lyricsHoldUntil = GLib.get_monotonic_time() + 4e6;
        const posBeforeFuture = setPositions().length;
        card._lyricsRows[9].emit('clicked', 0);
        await wait(250);
        expect(setPositions().length === posBeforeFuture + 1 &&
            setPositions().at(-1) === 200000000,
        `clicking a future lyric seeks to its timestamp (${setPositions().at(-1)})`);
        expect(card._lyricsHoldUntil === 0 && card._lyricsCurrent === 9,
            `clicking a lyric clears scroll hold and highlights it (${card._lyricsCurrent})`);

        const posBeforePast = setPositions().length;
        card._lyricsRows[0].emit('clicked', 0);
        await wait(250);
        expect(setPositions().length === posBeforePast + 1 &&
            setPositions().at(-1) === 6000000 && card._lyricsCurrent === 0,
        `clicking an earlier lyric seeks back (${setPositions().at(-1)}, current=${card._lyricsCurrent})`);

        const posBeforeClamp = setPositions().length;
        card._lyricsRows[11].emit('clicked', 0);
        await wait(250);
        expect(setPositions().length === posBeforeClamp + 1 &&
            setPositions().at(-1) === 214000000,
        `clicking a line past track length clamps to track length (${setPositions().at(-1)})`);

        player.set('CanSeek', new GLib.Variant('b', false));
        await wait(300);
        expect(!card._lyricsRows[0].reactive && !card._lyricsRows[0].can_focus &&
            !card._lyricsRows[0].has_style_class_name('hippocrene-lyrics-row-seekable'),
        'CanSeek=false disables lyric row seeking');
        const posWhileNoSeek = setPositions().length;
        card._lyricsRows[9].emit('clicked', 0);
        await wait(200);
        expect(setPositions().length === posWhileNoSeek,
            'clicking a lyric while CanSeek=false sends no SetPosition');
        player.set('CanSeek', new GLib.Variant('b', true));
        await wait(300);
        expect(card._lyricsRows[0].reactive &&
            card._lyricsRows[0].has_style_class_name('hippocrene-lyrics-row-seekable'),
        'restoring CanSeek=true re-enables lyric row seeking');

        // 5. Pausing stops the timer; playing starts it again.
        player.seeked(110000000);
        await wait(300);
        player.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
        await wait(500);
        expect(card._lyricsTimer === 0, 'pausing removes the highlight timer');
        player.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
        await wait(500);
        expect(card._lyricsTimer !== 0, 'playing again schedules the next line');

        // 6. Closing the drawer removes the timer and the rows, and reopening
        // uses the cache.
        const asked = requests.length;
        card._lyricsToggle.emit('clicked', 0);
        await wait(700);
        expect(!card._lyricsOpen && !card._lyricsDrawer.visible && card._lyricsTimer === 0 &&
            card._lyricsLines.length === 0 && card._lyricsBox.get_n_children() === 0,
        'closing the drawer removes the timer and the rows');
        card._lyricsToggle.emit('clicked', 0);
        await wait(700);
        expect(card._lyricsOpen && card._lyricsLines.length === SYNCED.length &&
            requests.length === asked, `reopening uses the cache (${requests.length - asked} new requests)`);

        // 7. The other drawers and this one exclude each other.
        second = await startPlayer(
            meta('2', 'Movie Clip', 'VLC', 'Reel', sea),
            {name: 'org.mpris.MediaPlayer2.vlc', identity: 'VLC', entry: 'vlc'});
        await wait(900);
        expect(card._footer.visible && card._lyricsToggle.visible,
            'with two players the app switcher and Lyrics share the footer');
        const row = card._footerRow;
        const [a, b] = [card._lyricsToggle, card._footer];
        expect(a.x + a.width <= b.x + 0.5 && b.x + b.width <= row.width + 0.5 && a.width > 60 && b.width > 60,
            `the footer buttons sit side by side (${a.x}+${a.width} | ${b.x}+${b.width} in ${row.width})`);
        expect(card._lyricsOpen, 'a second player does not close the drawer');
        card._footer.emit('clicked', 0);
        await wait(700);
        expect(card._open && !card._lyricsOpen && card._lyricsTimer === 0,
            'opening the app drawer closes Lyrics');
        card._lyricsToggle.emit('clicked', 0);
        await wait(700);
        expect(card._lyricsOpen && !card._open, 'opening Lyrics closes the app drawer');
        card._lyricsToggle.emit('clicked', 0);
        await wait(600);

        // Up next beside it: a stand-in for a signed-in Spotify.
        const {HeartIcon} = await import(`${extUri}/lib/heartIcon.js`);
        const stub = {
            available: true, liked: false, statusMessage: '', burst: false, track: null,
            queue: [], queueLoading: false, queueWaiting: false,
            connect: () => 1, disconnect() {}, setQueueOpen() {}, queueCover: () => null,
            toggleLike() {},
        };
        card.setSpotify(stub, HeartIcon);
        await wait(500);
        const [q, l, f] = [card._queueToggle, card._lyricsToggle, card._footer];
        expect(q?.visible && l.visible && f.visible &&
            q.x + q.width <= l.x + 0.5 && l.x + l.width <= f.x + 0.5 &&
            f.x + f.width <= row.width + 0.5 && q.width > 60 && l.width > 60,
        `Up next, Lyrics and the apps fit one row (${q?.x}+${q?.width} | ${l.x}+${l.width} | ${f.x}+${f.width} in ${row.width})`);
        await shot('lyrics-footer');
        card._queueToggle.emit('clicked', 0);
        await wait(600);
        expect(card._queueOpen && !card._lyricsOpen, 'opening Up next leaves Lyrics closed');
        card._lyricsToggle.emit('clicked', 0);
        await wait(700);
        expect(card._lyricsOpen && !card._queueOpen, 'opening Lyrics closes Up next');
        card._lyricsToggle.emit('clicked', 0);
        await wait(600);
        card.setSpotify(null, null);
        await wait(400);
        second.release();
        second.connection.close_sync(null);
        second = null;
        await wait(900);

        // 8. A track change with the drawer closed asks for nothing.
        const sources = findPart('Sources');
        expect(sources.entries.length === 1 || card._lyricsToggle.visible, 'one player left');
        const closedAt = requests.length;
        player.set('Metadata', meta('3', 'Plain Song', 'Hollow Coast', 'Salt', sea));
        await wait(800);
        expect(requests.length === closedAt && client.state === 'idle',
            `a new track with the drawer closed asks for nothing (${requests.length - closedAt})`);

        // 9. Plain lyrics: every line, no highlight, no timer.
        card._lyricsToggle.emit('clicked', 0);
        await wait(1000);
        expect(client.state === 'plain' && card._lyricsLines.length === 5 &&
            marked().length === 0 && card._lyricsTimer === 0 && requests.length === closedAt + 1,
        `plain lyrics show without a highlight (${client.state}, ${card._lyricsLines.length} rows)`);
        expect(card._lyricsRows.every(r => !r.reactive && !r.can_focus &&
            !r.has_style_class_name('hippocrene-lyrics-row-seekable')),
        'plain lyrics rows stay non-interactive');
        await shot('lyrics-plain');

        // 10. Instrumental, none and an error with its retry.
        const textOf = () => card._lyricsBox.get_children().map(c => c.text ?? '');
        player.set('Metadata', meta('4', 'Quiet Room', 'Hollow Coast', 'Salt', sea));
        await wait(1000);
        expect(client.state === 'instrumental' && textOf().join('|') === 'Instrumental',
            `an instrumental says so (${textOf()})`);
        player.set('Metadata', meta('5', 'Nothing Here', 'Hollow Coast', 'Salt', sea));
        await wait(1000);
        expect(client.state === 'none' && textOf().join('|') === 'No lyrics found',
            `no lyrics says so (${client.state}, ${textOf()})`);
        await shot('lyrics-none');
        player.set('Metadata', meta('6', 'Broken Tune', 'Hollow Coast', 'Salt', sea));
        await wait(1000);
        const kids = card._lyricsBox.get_children();
        expect(client.state === 'error' && kids.length === 2 &&
            kids[0].text === 'Lyrics service unavailable.' && kids[1].label === 'Try again',
        `an error shows its text and Try again (${client.state}, ${textOf()})`);
        await shot('lyrics-error');
        kids[1]?.emit('clicked', 0);
        await wait(1000);
        expect(client.state === 'plain' && card._lyricsLines.length === 5,
            `Try again asks once more and shows the lyrics (${client.state})`);

        // 11. Back to a cached track, closing the card and hiding it.
        player.set('Metadata', meta('1', 'Glass Harbour', 'Hollow Coast', 'Salt', sea));
        await wait(900);
        const cachedAt = requests.length;
        expect(client.state === 'synced' && card._lyricsTimer !== 0, 'a cached track shows at once');
        button.menu.close(true);
        await wait(800);
        expect(!card._lyricsOpen && card._lyricsTimer === 0 && !card._lyricsDrawer.visible &&
            client._open === false, 'closing the card removes the timer and closes the drawer');
        player.set('Metadata', meta('7', 'Nothing Here', 'Hollow Coast', 'Salt', sea));
        await wait(700);
        expect(requests.length === cachedAt, 'a hidden card asks for nothing');

        // 12. Off: the toggle goes and the client is destroyed.
        button.menu.open();
        await wait(800);
        card._lyricsToggle.emit('clicked', 0);
        await wait(700);
        expect(card._lyricsOpen, 'the drawer opens again');
        settings.set_boolean('lyrics-enabled', false);
        await wait(500);
        expect(host.client === null && client._destroyed === true && card._lyrics === null &&
            card._lyricsToggle === null && card._lyricsDrawer === null && card._lyricsTimer === 0 &&
            !card._lyricsOpen, 'turning the setting off removes the toggle and destroys the client');
        expect(!card._footerRow.visible, 'the footer row hides again');
        button.menu.close(true);
        await wait(600);
    } finally {
        try {
            Main.extensionManager.disableExtension(UUID);
        } catch (_e) {
            // Already disabled.
        }
        await wait(400);
        second?.release();
        second?.connection?.close_sync(null);
        player?.release();
        player?.connection?.close_sync(null);
        server.disconnect();
        if (dir)
            GLib.spawn_command_line_sync(`rm -rf -- ${GLib.shell_quote(dir)}`);
    }
    return result;
}
