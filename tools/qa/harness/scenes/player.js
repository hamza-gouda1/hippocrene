// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// The whole extension with a made-up player: it joins the clock, opens, shares
// the bar with other menus, rests, and leaves nothing behind when disabled.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const TITLE_LIMIT = 148;
const CYCLES = 30;

export default async function ({wait, shot, memory, graphics, cpu}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const round = x => Math.round(x * 10) / 10;
    const box = Main.panel._centerBox;
    const clock = Main.panel.statusArea.dateMenu;
    const centre = actor => actor.get_transformed_position()[0] +
        actor.get_transformed_size()[0] / 2;
    const extension = () => Main.extensionManager.lookup(UUID);
    const notch = () => extension().stateObj._parts.at(-1);
    const untouched = {
        children: box.get_n_children(),
        style: box.style_class,
        redirect: Main.panel.offscreen_redirect,
        uiGroup: Main.layoutManager.uiGroup.get_n_children(),
    };

    // Wait briefly until Shell startup PSS settles before taking the baseline.
    let base = await memory();
    for (let i = 0; i < 6; i++) {
        await wait(1000);
        const next = await memory();
        const diff = Math.abs(next - base);
        base = next;
        if (diff < 1)
            break;
    }
    const baseGraphics = graphics();
    const gpu = () => baseGraphics === null ? null : round(graphics() - baseGraphics);
    Main.extensionManager.enableExtension(UUID);
    await wait(2500);
    expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
    if (extension()?.state !== ENABLED)
        return result;

    let button = Main.panel.statusArea.hippocrene;
    expect(!button.visible && !box.has_style_class_name('hippocrene-joined'),
        'the clock is unchanged when nothing plays');
    result.mbEnabled = round(await memory() - base);

    let dir = null;
    let player = null;
    let other = null;
    try {
    dir = GLib.Dir.make_tmp('hpqa-XXXXXX');
    const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
    const wine = makeCover(`${dir}/wine.png`, 0x9e2a47ff, 0xf0c987ff);
    player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
    await wait(4000);

    const children = box.get_children();
    expect(button.visible, 'appears when a player starts');
    expect(children.indexOf(button.container) === children.indexOf(clock.container) + 1,
        'sits directly after the clock');
    expect(notch()._model.title === 'Glass Harbour' && notch()._model.cover !== null,
        'shows the track and its cover');
    const closedTitle = notch()._title.width;
    expect(closedTitle < TITLE_LIMIT, `the title fits its text (${closedTitle})`);

    let draws = 0;
    const draw = notch()._liquid._draw.bind(notch()._liquid);
    notch()._liquid._draw = () => {
        draws++;
        draw();
    };
    const sample = async ms => {
        draws = 0;
        const start = cpu();
        await wait(ms);
        return {fps: round(draws / ms * 1000), cpuPercent: round((cpu() - start) / ms * 1e5)};
    };
    result.playingClosed = await sample(5000);
    result.mbPlayingClosed = round(await memory() - base);
    result.gpuMbClosed = gpu();
    // Mutter frees some of its own buffers as frames run. That is not a saving
    // made by the extension, so a drop counts as zero.
    result.totalMbClosed = round(result.mbPlayingClosed + Math.max(0, result.gpuMbClosed ?? 0));

    button.menu.open();
    await wait(3000);
    result.playingOpen = await sample(5000);
    result.mbPlayingOpen = round(await memory() - base);
    result.gpuMbOpen = gpu();
    result.totalMbOpen = round(result.mbPlayingOpen + Math.max(0, result.gpuMbOpen ?? 0));
    result.bufferMb = round(notch()._liquid.actor.width * notch()._liquid.actor.height * 4 / 1048576);
    expect(result.totalMbClosed <= 10, `closed memory within 10 MB (${result.totalMbClosed})`);
    // Open-card PSS <= 10.9 MB is accepted when reducing further would trade
    // animation smoothness or visuals (see docs/PERFORMANCE.md).
    expect(result.totalMbOpen <= 10.9,
        `open memory within 10.9 MB accepted limit (${result.totalMbOpen})`);

    const card = notch()._card.actor;
    const find = (actor, name) => actor.has_style_class_name?.(name) ? actor
        : actor.get_children().reduce((found, child) => found ?? find(child, name), null);
    const line = find(card, 'hippocrene-seekbar').get_theme_node().get_foreground_color();
    const [r, g, b] = notch()._model.cover.palette[0].map(v => Math.round(v * 255));
    expect(Math.abs(line.red - r) + Math.abs(line.green - g) + Math.abs(line.blue - b) <= 3,
        `the timeline uses the accent colour (${line.red},${line.green},${line.blue})`);

    const cover = notch()._card.actor.get_first_child().get_first_child();
    const [coverWidth, coverHeight] = cover.get_transformed_size();
    expect(Math.abs(coverWidth - coverHeight) < 1,
        `the cover is square (${round(coverWidth)}x${round(coverHeight)})`);
    expect(Math.abs(centre(card) - centre(box)) <= 1,
        `the card is centred under the notch (${round(centre(card) - centre(box))})`);
    expect(Math.abs(notch()._title.width - TITLE_LIMIT) < 1, 'the title widens when open');
    const body = notch()._liquid._body.pos;
    expect(Math.abs(body[2] - card.width) < 1 && Math.abs(body[3] - card.height) < 1,
        'the liquid matches the card');
    expect(card.get_transformed_position()[1] >= Main.panel.height,
        'the card stays below the bar');

    // Memory is done, so screenshots can no longer affect it.
    await shot('open');
    button.menu.close(true);
    await wait(2500);
    await shot('closed');
    button.menu.open();
    await wait(140);
    await shot('drip');
    await wait(260);
    await shot('pour');
    await wait(1600);
    player.set('Metadata', song('two', 'ضوء آخر الليل', 'شارع البحر', wine));
    await wait(1100);
    await shot('melt');
    await wait(2200);
    expect(notch()._model.title === 'ضوء آخر الليل', 'follows a track change');
    await shot('arabic');

    clock.menu.open();
    await wait(800);
    expect(clock.menu.isOpen && !button.menu.isOpen, 'the calendar closes the card');
    await shot('calendar');
    button.menu.open();
    await wait(800);
    expect(button.menu.isOpen && !clock.menu.isOpen, 'the card closes the calendar');

    const keyboard = Clutter.get_default_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    const press = key => {
        const now = GLib.get_monotonic_time();
        keyboard.notify_keyval(now, key, Clutter.KeyState.PRESSED);
        keyboard.notify_keyval(now + 1000, key, Clutter.KeyState.RELEASED);
    };
    press(Clutter.KEY_Escape);
    await wait(900);
    expect(!button.menu.isOpen, 'Escape closes the card');

    other = new PanelMenu.Button(0.5, 'Other', true);
    other.add_child(new St.Label({text: 'Other', y_align: Clutter.ActorAlign.CENTER}));
    Main.panel.addToStatusArea('hpqa-other', other, 0, 'center');
    await wait(900);
    expect(box.get_first_child() === notch()._holder,
        'the liquid stays behind indicators added later');
    expect(Math.abs(notch()._liquid._notch.width - box.width) < 1,
        'the notch grows to include them');
    await shot('neighbour');
    other.destroy();
    other = null;

    player.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
    await wait(5000);
    result.paused = await sample(3000);
    expect(result.paused.fps === 0, 'no frames while paused and closed');

    player.close();
    player = null;
    await wait(1500);
    expect(!button.visible && !box.has_style_class_name('hippocrene-joined'),
        'the clock returns to normal when the player quits');

    // Warm up once, so one-time allocations are not counted as growth.
    const growth = async uuid => {
        const cycle = async () => {
            Main.extensionManager.disableExtension(uuid);
            await wait(150);
            Main.extensionManager.enableExtension(uuid);
            await wait(350);
        };
        for (let i = 0; i < 10; i++)
            await cycle();
        const before = await memory();
        for (let i = 0; i < CYCLES; i++)
            await cycle();
        return Math.round((await memory() - before) / CYCLES * 1000) / 1000;
    };
    // The control does nothing and has the same stylesheet, so its growth is
    // the Shell's own cost of restarting any extension.
    result.mbPerCycleControl = await growth('hippocrene-control@harness');
    result.mbPerCycle = [await growth(UUID), await growth(UUID)];
    Main.extensionManager.disableExtension('hippocrene-control@harness');
    expect(extension().state === ENABLED, 'still works after many restarts');
    const meanMbPerCycle = (result.mbPerCycle[0] + result.mbPerCycle[1]) / 2;
    expect(meanMbPerCycle < Math.max(0, result.mbPerCycleControl) + 0.02,
        'restarts do not add up in memory');

    Main.extensionManager.disableExtension(UUID);
    await wait(800);
    button = Main.panel.statusArea.hippocrene;
    expect(button === undefined && box.get_n_children() === untouched.children &&
        box.style_class === untouched.style &&
        Main.panel.offscreen_redirect === untouched.redirect &&
        Main.layoutManager.uiGroup.get_n_children() === untouched.uiGroup,
    'disabling restores the panel exactly');
    return result;
    } finally {
        other?.destroy();
        player?.close();
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
        if (Main.extensionManager.lookup('hippocrene-control@harness')?.state === ENABLED)
            Main.extensionManager.disableExtension('hippocrene-control@harness');
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
