// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Isolated GNOME Shell scene verifying real Mutter virtual-keyboard events for
// Space and media Play/Pause while the card is open across click, global
// shortcut, keyboard-open, Tab focus, Return activation, and uncontrollable mode.

import Clutter from 'gi://Clutter';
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
    const notch = () => extension()?.stateObj?._parts?.at(-1) ?? null;

    const seat = Clutter.get_default_backend().get_default_seat();
    const kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    const pressKey = async (keyval, holdMod = 0) => {
        const t = GLib.get_monotonic_time();
        if (holdMod)
            kbd.notify_keyval(t, holdMod, Clutter.KeyState.PRESSED);
        kbd.notify_keyval(t + 1000, keyval, Clutter.KeyState.PRESSED);
        await wait(60);
        kbd.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.RELEASED);
        if (holdMod)
            kbd.notify_keyval(GLib.get_monotonic_time() + 1000, holdMod, Clutter.KeyState.RELEASED);
        await wait(120);
    };

    let dir = null;
    let player = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2500);
        expect(extension()?.state === ENABLED,
            `extension enabled (${extension()?.error ?? extension()?.state})`);
        if (extension()?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-keys-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        player = await startPlayer(song('k1', 'Evening Air', 'Glass Coast', sea));
        await wait(3000);

        const button = Main.panel.statusArea.hippocrene;
        const menu = button.menu;
        const card = notch()._card;
        const model = notch()._model;

        let playPauseCalls = 0;
        let nextCalls = 0;
        let seekCalls = 0;
        const origOnMethod = player._onMethod.bind(player);
        player._onMethod = (iface, method, params, invocation) => {
            if (method === 'PlayPause') {
                playPauseCalls++;
                const cur = player.player.PlaybackStatus.get_string()[0];
                player.set('PlaybackStatus',
                    new GLib.Variant('s', cur === 'Playing' ? 'Paused' : 'Playing'));
            } else if (method === 'Next') {
                nextCalls++;
            } else if (method === 'Seek' || method === 'SetPosition') {
                seekCalls++;
            }
            origOnMethod(iface, method, params, invocation);
        };

        // 1. Opened by pointer-style click (menu.open): Space & media keys toggle playback.
        menu.open(true);
        await wait(900);
        expect(menu.isOpen, 'menu opens on click');

        const before1 = playPauseCalls;
        await pressKey(Clutter.KEY_space);
        expect(menu.isOpen, 'Space keeps click-opened card open');
        expect(playPauseCalls === before1 + 1,
            `Space triggers playPause once when opened by click (${playPauseCalls - before1})`);
        expect(!model.playing, 'Space pauses active track');

        await pressKey(Clutter.KEY_space);
        expect(model.playing, 'second Space resumes playback');

        await pressKey(Clutter.KEY_AudioPause);
        expect(!model.playing, 'AudioPause pauses playback');

        await pressKey(Clutter.KEY_AudioPlay);
        expect(model.playing, 'AudioPlay resumes playback');
        await shot('keys-open');

        // 2. Opened by global shortcut toggle(): Space still toggles playback.
        menu.close(false);
        await wait(400);
        notch().toggle();
        await wait(900);
        expect(menu.isOpen, 'shortcut opens menu');
        const before2 = playPauseCalls;
        await pressKey(Clutter.KEY_space);
        expect(menu.isOpen && playPauseCalls === before2 + 1 && !model.playing,
            'Space toggles playback after shortcut open');
        await pressKey(Clutter.KEY_space);

        // 3. Opened via keyboard Return / Space on NotchButton:
        //    menu opens and focus leaves NotchButton, so Space toggles play rather than closing.
        for (const openKey of [Clutter.KEY_Return, Clutter.KEY_space]) {
            menu.close(false);
            await wait(350);
            button.grab_key_focus();
            await wait(80);
            await pressKey(openKey);
            await wait(800);
            expect(menu.isOpen, `keyboard 0x${openKey.toString(16)} on NotchButton opens menu`);
            expect(global.stage.get_key_focus() !== button,
                `focus moves off NotchButton after 0x${openKey.toString(16)} open`);
            const beforeKb = playPauseCalls;
            await pressKey(Clutter.KEY_space);
            expect(menu.isOpen && playPauseCalls === beforeKb + 1,
                `Space toggles play without closing after 0x${openKey.toString(16)} open`);
        }
        if (!model.playing)
            await pressKey(Clutter.KEY_space);

        // 4. Real Tab navigation & Return activation while Space toggles play without skipping/seeking.
        const visited = [];
        for (let i = 0; i < 12; i++) {
            await pressKey(Clutter.KEY_Tab);
            const focused = global.stage.get_key_focus();
            if (focused && !visited.includes(focused) && focused !== menu.actor)
                visited.push(focused);
        }
        expect(visited.length >= 6, `Tab navigates card controls (${visited.length})`);

        card._next.grab_key_focus();
        await wait(80);
        await shot('keys-focused');
        const nextBefore = nextCalls;
        const playBeforeNext = playPauseCalls;
        await pressKey(Clutter.KEY_space);
        expect(nextCalls === nextBefore, 'Space on focused Next never skips');
        expect(playPauseCalls === playBeforeNext + 1, 'Space on focused Next toggles playback');

        await pressKey(Clutter.KEY_Return);
        expect(nextCalls === nextBefore + 1, 'Return activates focused Next button');

        card._shuffle.grab_key_focus();
        await wait(80);
        const shuffleBefore = Boolean(model.shuffle);
        await pressKey(Clutter.KEY_Return);
        expect(Boolean(model.shuffle) !== shuffleBefore, 'Return activates focused Shuffle button');

        card._bar.actor.grab_key_focus();
        await wait(80);
        const seekBefore = seekCalls;
        const playBeforeSeek = playPauseCalls;
        await pressKey(Clutter.KEY_space);
        expect(seekCalls === seekBefore, 'Space on focused SeekBar never seeks');
        expect(playPauseCalls === playBeforeSeek + 1, 'Space on focused SeekBar toggles playback');

        // 5. Modifier + Space does not trigger playPause.
        const playBeforeMod = playPauseCalls;
        await pressKey(Clutter.KEY_space, Clutter.KEY_Control_L);
        expect(playPauseCalls === playBeforeMod, 'Ctrl+Space does not trigger playPause');

        // 6. Uncontrollable player (CanPlay=false, CanPause=false): Space is inert & does not skip/seek.
        player.set('CanPlay', new GLib.Variant('b', false));
        player.set('CanPause', new GLib.Variant('b', false));
        await wait(250);
        card._next.grab_key_focus();
        await wait(80);
        const ppLocked = playPauseCalls;
        const nextLocked = nextCalls;
        const wasPlaying = model.playing;
        await pressKey(Clutter.KEY_space);
        expect(playPauseCalls === ppLocked && nextCalls === nextLocked && model.playing === wasPlaying,
            'Space does nothing when player cannot play/pause');
        expect(menu.isOpen, 'menu stays open on Space when uncontrollable');

        result.visitedControls = visited.length;
        result.playPauseCalls = playPauseCalls;
        result.nextCalls = nextCalls;
        result.seekCalls = seekCalls;
        return result;
    } finally {
        player?.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
    }
}
