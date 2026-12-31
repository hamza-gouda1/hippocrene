// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Cover flight between notch and card: sub-pixel landing across open, close,
// notch width changes, mid-flight reversals, track changes, layout shifts,
// Calm mode, animations-off, rapid toggles and mid-flight disable.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;

function rectError(a, b) {
    if (!a || !b)
        return Infinity;
    return Math.max(
        Math.abs(a.x - b.x),
        Math.abs(a.y - b.y),
        Math.abs(a.width - b.width),
        Math.abs(a.height - b.height)
    );
}

export default async function ({wait, shot}) {
    const result = {failed: [], errors: {}};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const round2 = x => Math.round(x * 100) / 100;
    const extension = () => Main.extensionManager.lookup(UUID);
    const notch = () => extension()?.stateObj?._parts?.at(-1) ?? null;
    const uiGroup = Main.layoutManager.uiGroup;
    const untouchedUiGroup = uiGroup.get_n_children();

    let dir = null;
    let player = null;
    let other = null;
    let inhibited = false;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-flight-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        const wine = makeCover(`${dir}/wine.png`, 0x9e2a47ff, 0xf0c987ff);
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(3500);

        const button = Main.panel.statusArea.hippocrene;
        const flight = notch()._flight;
        const enabledUiGroup = uiGroup.get_n_children();
        const flightCount = () => uiGroup.get_children()
            .filter(a => a.has_style_class_name?.('hippocrene-cover-flight')).length;
        expect(button?.visible === true && !!flight, 'notch and flight ready');

        // 1. Open flight: single actor, hidden slot opacity during flight, <= 1 px land
        button.menu.open();
        await wait(90);
        expect(flight.active && flightCount() === 1 &&
            uiGroup.get_n_children() === enabledUiGroup + 1,
        `open spawns one temporary uiGroup actor (delta=${uiGroup.get_n_children() - enabledUiGroup}, flights=${flightCount()})`);
        expect(notch()._card.coverActor.opacity === 0 && notch()._thumb.actor.opacity === 255,
            'open flight hides card cover slot without hiding thumb');
        await shot('open-mid');
        await wait(700);
        const errOpen = rectError(flight.lastLandedRect, notch()._card.coverRect());
        result.errors.open = round2(errOpen);
        expect(errOpen <= 1 && !flight.active && flight.actor === null &&
            flight._timeline === null && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._card.coverActor.opacity === 255,
        `open flight lands within 1 px (err=${errOpen}, active=${flight.active}, delta=${uiGroup.get_n_children() - enabledUiGroup})`);

        // 2. Close flight while notch width shrinks: <= 1 px land at live thumb rect
        button.menu.close(true);
        await wait(45);
        expect(flight.active && flightCount() === 1 &&
            uiGroup.get_n_children() === enabledUiGroup + 1 &&
            notch()._thumb.actor.opacity === 0,
        'close flight spawns single actor and hides thumb while flying');
        await shot('close-mid');
        await wait(700);
        const errClose = rectError(flight.lastLandedRect, notch()._thumbRect());
        result.errors.close = round2(errClose);
        expect(errClose <= 1 && !flight.active && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._thumb.actor.opacity === 255,
        `close flight lands within 1 px after notch shrinks (err=${errClose})`);

        // 3. Mid-flight reversals: open->close and close->open reuse the same single actor
        button.menu.open();
        await wait(140);
        const openMidActor = flight.actor;
        expect(flight.active && !!openMidActor, 'open flight active before reversal');
        button.menu.close(true);
        expect(flight.active && flight.actor === openMidActor && flightCount() === 1 &&
            uiGroup.get_n_children() === enabledUiGroup + 1,
        'open->close reversal reuses the same single flight actor');
        await wait(700);
        const errRevClose = rectError(flight.lastLandedRect, notch()._thumbRect());
        result.errors.revClose = round2(errRevClose);
        expect(errRevClose <= 1 && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._thumb.actor.opacity === 255 && notch()._card.coverActor.opacity === 255,
        `open->close reversal lands within 1 px (err=${errRevClose})`);

        button.menu.open();
        await wait(700);
        button.menu.close(true);
        await wait(110);
        const closeMidActor = flight.actor;
        expect(flight.active && !!closeMidActor, 'close flight active before reopen');
        button.menu.open();
        await wait(60);
        expect(flight.active && flight.actor === closeMidActor && flightCount() === 1 &&
            uiGroup.get_n_children() === enabledUiGroup + 1,
        'close->open reversal reuses the same single flight actor');
        await wait(700);
        const errRevOpen = rectError(flight.lastLandedRect, notch()._card.coverRect());
        result.errors.revOpen = round2(errRevOpen);
        expect(errRevOpen <= 1 && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._thumb.actor.opacity === 255 && notch()._card.coverActor.opacity === 255,
        `close->open reversal lands within 1 px (err=${errRevOpen})`);

        // 4. Track change mid-flight updates cover and still lands within 1 px
        button.menu.close(true);
        await wait(650);
        button.menu.open();
        await wait(110);
        const trackMidActor = flight.actor;
        player.set('Metadata', song('two', 'Crimson Velvet', 'Velvet Studio', wine));
        await wait(700);
        const errTrack = rectError(flight.lastLandedRect, notch()._card.coverRect());
        result.errors.trackChange = round2(errTrack);
        expect(!!trackMidActor && errTrack <= 1 && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._card.coverActor.opacity === 255,
        `track change mid-flight lands within 1 px (err=${errTrack})`);

        // 5. Screen/panel layout shift mid-flight: adding and removing neighbour indicator
        button.menu.close(true);
        await wait(650);
        button.menu.open();
        await wait(100);
        other = new PanelMenu.Button(0.5, 'Wide Neighbour', true);
        other.add_child(new St.Label({text: 'Wide Neighbour Panel Item',
            y_align: Clutter.ActorAlign.CENTER}));
        Main.panel.addToStatusArea('hpqa-flight-other', other, 0, 'center');
        await wait(750);
        const errShiftOpen = rectError(flight.lastLandedRect, notch()._card.coverRect());
        result.errors.layoutOpen = round2(errShiftOpen);
        expect(errShiftOpen <= 1,
            `open flight tracks live panel shift within 1 px (err=${errShiftOpen})`);

        button.menu.close(true);
        await wait(100);
        other.destroy();
        other = null;
        await wait(750);
        const errShiftClose = rectError(flight.lastLandedRect, notch()._thumbRect());
        result.errors.layoutClose = round2(errShiftClose);
        expect(errShiftClose <= 1,
            `close flight tracks live panel shift within 1 px (err=${errShiftClose})`);

        // 6. Calm mode & animations-off (initial and mid-flight)
        notch()._settings.set_string('motion', 'calm');
        button.menu.open();
        await wait(550);
        const errCalm = rectError(flight.lastLandedRect, notch()._card.coverRect());
        result.errors.calmOpen = round2(errCalm);
        expect(errCalm <= 1, `calm mode flight lands within 1 px (err=${errCalm})`);
        notch()._settings.set_string('motion', 'full');
        button.menu.close(true);
        await wait(600);

        St.Settings.get().inhibit_animations();
        inhibited = true;
        button.menu.open();
        await wait(60);
        expect(!flight.active && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._card.coverActor.opacity === 255, 'animations off skips open flight');
        button.menu.close(true);
        await wait(60);
        expect(!flight.active && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._thumb.actor.opacity === 255, 'animations off skips close flight');
        St.Settings.get().uninhibit_animations();
        inhibited = false;

        button.menu.open();
        await wait(100);
        expect(flight.active, 'flight running before mid-flight animations-off check');
        St.Settings.get().inhibit_animations();
        inhibited = true;
        await wait(40);
        expect(!flight.active && flightCount() === 0 &&
            uiGroup.get_n_children() === enabledUiGroup &&
            notch()._card.coverActor.opacity === 255 && notch()._thumb.actor.opacity === 255,
        'inhibit animations mid-flight cancels cleanly');
        button.menu.close(false);
        St.Settings.get().uninhibit_animations();
        inhibited = false;
        await wait(300);

        // 7. Rapid open/close stress -> single actor max, 0 fps & clean opacities after
        let maxDelta = 0;
        for (let i = 0; i < 20; i++) {
            button.menu.toggle();
            await wait(i % 2 ? 35 : 55);
            maxDelta = Math.max(maxDelta, uiGroup.get_n_children() - enabledUiGroup);
        }
        if (button.menu.isOpen)
            button.menu.close(true);
        await wait(900);
        expect(maxDelta <= 1 && !flight.active && flight._timeline === null &&
            flightCount() === 0 && uiGroup.get_n_children() === enabledUiGroup &&
            notch()._thumb.actor.opacity === 255 && notch()._card.coverActor.opacity === 255,
        `rapid toggling keeps <= 1 actor and settles to 0 fps (maxDelta=${maxDelta})`);

        // 8. Regression checks for stranded opacity & partial metadata updates
        // Stream takeover while _pendingOpenFlight is still queued restores coverActor opacity
        button.menu.close(false);
        await wait(250);
        button.menu.open();
        expect(!!notch()._pendingOpenFlight && notch()._card.coverActor.opacity === 0,
            'open queues pending open flight and hides card slot');
        const protoCard = Object.getPrototypeOf(notch()._card);
        const origDesc = Object.getOwnPropertyDescriptor(protoCard, 'isStream');
        Object.defineProperty(notch()._card, 'isStream', {get: () => true, configurable: true});
        notch()._sync();
        delete notch()._card.isStream;
        expect(notch()._card.coverActor.opacity === 255 && notch()._thumb.actor.opacity === 255,
            `stream takeover during _pendingOpenFlight restores opacities (card=${notch()._card.coverActor.opacity}, thumb=${notch()._thumb.actor.opacity})`);
        if (origDesc) { /* getter restored on prototype via delete */ }
        if (button.menu.isOpen)
            button.menu.close(false);
        await wait(250);

        // Unmapped card during _pendingOpenFlight recovers to full opacity via retries/guard
        button.menu.open();
        await wait(120);
        notch()._card.actor.hide();
        notch()._pendingOpenFlight = notch()._thumbRect();
        notch()._card.coverActor.opacity = 0;
        notch()._openFlightRetries = 0;
        notch()._queueSync();
        await wait(500);
        notch()._card.actor.show();
        await wait(250);
        expect(notch()._card.coverActor.opacity === 255 && flightCount() === 0,
            `unmapped card during _pendingOpenFlight recovers opacity (card=${notch()._card.coverActor.opacity}, flights=${flightCount()})`);

        // Same-track Metadata with empty artUrl keeps loaded cover & texture visible
        player.set('Metadata', song('two', 'Crimson Velvet', 'Velvet Studio', ''));
        await wait(400);
        expect(notch()._model.cover !== null && notch()._card.coverActor.opacity === 255 &&
            notch()._card.coverTexture !== null,
        `same-track empty artUrl preserves loaded cover (cover=${notch()._model.cover !== null}, opacity=${notch()._card.coverActor.opacity}, tex=${notch()._card.coverTexture !== null})`);
        await shot('art-kept');
        if (button.menu.isOpen)
            button.menu.close(false);
        await wait(250);

        // Track change while hidden during a close flight must not reuse stale card texture
        button.menu.open();
        await wait(700);
        const staleCardTex = notch()._card.coverTexture;
        button.menu.close(true);
        await wait(40);
        player.set('Metadata', song('three', 'Harbour Dusk', 'Quiet Pier', sea));
        for (let i = 0; i < 20 && !notch()._card._coverDirty; i++)
            await wait(15);
        const dirty = notch()._card._coverDirty;
        const cardTex = notch()._card.coverTexture;
        const flightActive = flight.active;
        const flightTexMatches = !flightActive || flight._effect?.texture === notch()._thumb.texture;
        expect(Boolean(staleCardTex) && dirty === true && cardTex === null && flightTexMatches,
            `track change during close flight never hands stale card texture to CoverFlight (hadStale=${Boolean(staleCardTex)}, dirty=${dirty}, cardTexNull=${cardTex === null}, flightActive=${flightActive}, texMatch=${flightTexMatches})`);
        await wait(600);

        // 9. Disable mid-flight leaves zero temporary actors behind
        button.menu.open();
        await wait(100);
        expect(flight.active && flightCount() === 1 &&
            uiGroup.get_n_children() === enabledUiGroup + 1,
        'flight active right before mid-flight disable');
        Main.extensionManager.disableExtension(UUID);
        await wait(500);
        expect(uiGroup.get_n_children() === untouchedUiGroup,
            `disable mid-flight removes flight actor (delta=${uiGroup.get_n_children() - untouchedUiGroup})`);

        return result;
    } finally {
        if (inhibited)
            St.Settings.get().uninhibit_animations();
        other?.destroy();
        player?.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
    }
}
