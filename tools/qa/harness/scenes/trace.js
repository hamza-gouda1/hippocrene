// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Per-frame trace scene for Hippocrene: records join, open, close, mid-flight
// reversals, track changes (playing/paused/open), drawers, and leave.

import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, song, startPlayer} from '../fixtures.js';
import {FrameTracer, driverOf, pacerFpsOf, r2, r3, stageRect} from '../trace.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;
const OUT = GLib.getenv('HPQA_OUT');

function roundRectObj(rect) {
    if (!rect)
        return null;
    return {
        x: r2(rect.x),
        y: r2(rect.y),
        w: r2(rect.width),
        h: r2(rect.height),
        r: Number.isFinite(rect.radius) ? r2(rect.radius) : null,
    };
}

function allocSize(actor) {
    if (!actor || actor.is_destroyed?.() || !actor.mapped)
        return null;
    try {
        const box = actor.get_allocation_box();
        return [r2(box.get_width()), r2(box.get_height())];
    } catch {
        return null;
    }
}

export default async function ({wait}) {
    const result = {failed: [], segments: [], frameCounts: {}};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);
    const getNotch = () => extension()?.stateObj?._parts?.at(-1) ?? null;

    let dir = null;
    let player = null;
    let player2 = null;
    let tracer = null;
    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        const notch = getNotch();
        expect(Boolean(notch && notch._liquid && notch._flight && notch._card), 'notch ready');
        if (!notch || !notch._liquid)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-trace-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        const wine = makeCover(`${dir}/wine.png`, 0x9e2a47ff, 0xf0c987ff);

        let hpProbe = null;
        let flightProbe = null;
        tracer = new FrameTracer({
            actor: Main.panel,
            sample: () => {
                const n = getNotch();
                if (!n)
                    return {};
                const liquid = n._liquid;
                const flight = n._flight;
                const card = n._card;
                const anchor = n._anchor;
                const u = hpProbe?.uniforms ?? {};
                const liquidActor = stageRect(liquid?.actor);
                let holder = null;
                if (n._holder?.mapped) {
                    const [hx, hy] = n._holder.get_transformed_position();
                    if (Number.isFinite(hx) && Number.isFinite(hy))
                        holder = {x: r2(hx), y: r2(hy)};
                }
                const drawnNotch = liquidActor && Number.isFinite(u.u_notch_w) ? {
                    x: r2(liquidActor.x + u.u_notch_x),
                    y: r2(liquidActor.y + u.u_notch_y),
                    w: r2(u.u_notch_w),
                    h: r2(u.u_notch_h),
                    r: r2(u.u_notch_h * 0.5),
                } : null;
                const drawnBody = liquidActor && Number.isFinite(u.u_body_w) ? {
                    x: r2(liquidActor.x + u.u_body_x),
                    y: r2(liquidActor.y + u.u_body_y),
                    w: r2(u.u_body_w),
                    h: r2(u.u_body_h),
                    r: r2(Math.min(30, Math.min(u.u_body_w, u.u_body_h) * 0.5)),
                } : null;
                const body = liquid?._body;
                const springBody = holder && body ? {
                    x: r2(holder.x + body.pos[0]),
                    y: r2(holder.y + body.pos[1]),
                    w: r2(body.pos[2]),
                    h: r2(body.pos[3]),
                } : null;
                const springVel = body
                    ? [r2(body.vel[0]), r2(body.vel[1]), r2(body.vel[2]), r2(body.vel[3])]
                    : null;
                const springTarget = holder && body ? [
                    r2(holder.x + body.target[0]),
                    r2(holder.y + body.target[1]),
                    r2(body.target[2]),
                    r2(body.target[3]),
                ] : null;

                const menuOpen = Boolean(n._button?.menu?.isOpen);
                const entranceActors = card ? [
                    ['info', card._info],
                    ['timeline', card._timeline],
                    ['controls', card._controls],
                    ['outputRow', card._outputRow],
                    ['footerRow', card._footerRow],
                ] : [];
                const showEntrance = menuOpen || entranceActors.some(([, a]) => a && a.opacity < 255);
                const entrance = showEntrance ? entranceActors.map(([name, a]) => ({
                    name,
                    opacity: a ? a.opacity : null,
                    ty: a ? r2(a.translation_y) : null,
                })) : null;
                const textSlide = card?._textSlide?.items ? card._textSlide.items.map(item => ({
                    i: item.index,
                    opacity: item.actor.opacity,
                    blur: r2(item.effect?.radius ?? 0),
                })) : null;

                return {
                    hp: {
                        joined: Boolean(anchor?.has_style_class_name?.('hippocrene-joined')),
                        holderVis: Boolean(n._holder?.visible),
                        buttonVis: Boolean(n._button?.visible),
                        anchor: stageRect(anchor),
                        holder,
                        liquidActor,
                        liquidAlloc: allocSize(liquid?.actor),
                        uSize: Number.isFinite(u.u_size_x)
                            ? [r2(u.u_size_x), r2(u.u_size_y)] : null,
                        drawnNotch,
                        drawnBody,
                        springBody,
                        springVel,
                        springTarget,
                        stream: r3(u.u_stream ?? liquid?._stream ?? 0),
                        motion: r3(u.u_motion ?? liquid?._motion ?? 0),
                        since: r3(liquid?._since),
                        isOpen: Boolean(liquid?.isOpen),
                        settled: Boolean(body?.settled),
                        driver: driverOf(liquid),
                        pacerFps: pacerFpsOf(liquid),
                        drawCount: hpProbe?.draws ?? 0,
                        resizeCount: hpProbe?.resizes ?? 0,
                        paintCount: hpProbe?.paints ?? 0,
                    },
                    title: {
                        rect: stageRect(n._title),
                        w: r2(n._title?.width ?? 0),
                        opacity: n._title?.opacity ?? null,
                        ty: r2(n._title?.translation_y ?? 0),
                        text: n._title?.text ?? '',
                    },
                    thumb: {
                        rect: stageRect(n._thumb?.actor),
                        opacity: n._thumb?.actor?.opacity ?? null,
                        melt: r3(n._thumb?._progress ?? 1),
                    },
                    flight: {
                        active: Boolean(flight?.active),
                        pending: Boolean(n._pendingOpenFlight),
                        timelinePlaying: Boolean(flight?._timeline?.is_playing?.()),
                        rect: roundRectObj(flight?.currentRect),
                        actorRect: stageRect(flight?.actor),
                        drawCount: flightProbe?.draws ?? 0,
                    },
                    card: {
                        menuOpen,
                        mapped: Boolean(card?.actor?.mapped),
                        hasAlloc: Boolean(card?.actor?.has_allocation?.()),
                        rect: stageRect(card?.actor),
                        coverRect: roundRectObj(card?.coverRect?.()),
                        coverOpacity: card?.coverActor?.opacity ?? null,
                        coverMelt: r3(card?._cover?._progress ?? 1),
                        entrance,
                        textSlide,
                        drawer: {
                            open: Boolean(card?._open),
                            vis: Boolean(card?._drawer?.visible),
                            h: r2(card?._drawer?.height ?? 0),
                        },
                    },
                };
            },
        });
        hpProbe = tracer.probeLiquid('hp', notch._liquid);
        flightProbe = tracer.probeFlight('flight', notch._flight);

        const button = Main.panel.statusArea.hippocrene;

        // 1. Join the clock
        tracer.begin('join');
        tracer.mark('start-player');
        player = await startPlayer(song('one', 'One', 'Hollow Coast', sea));
        await wait(1200);
        tracer.end();
        await wait(1000);
        expect(button?.visible === true, 'button visible after join');

        // 2. Open
        tracer.begin('open');
        tracer.mark('open');
        button.menu.open();
        await wait(1600);
        tracer.end();
        expect(button.menu.isOpen, 'card open after open trace');

        // 3. Close
        tracer.begin('close');
        tracer.mark('close');
        button.menu.close(true);
        await wait(1600);
        tracer.end();
        expect(!button.menu.isOpen, 'card closed after close trace');

        // 4. Open while closing
        button.menu.open();
        await wait(1300);
        tracer.begin('open-while-closing');
        tracer.mark('close');
        button.menu.close(true);
        await wait(110);
        tracer.mark('reopen');
        button.menu.open();
        await wait(1600);
        tracer.end();
        expect(button.menu.isOpen, 'card open after open-while-closing');

        // 5. Close while opening
        button.menu.close(true);
        await wait(1400);
        tracer.begin('close-while-opening');
        tracer.mark('open');
        button.menu.open();
        await wait(110);
        tracer.mark('reclose');
        button.menu.close(true);
        await wait(1600);
        tracer.end();
        expect(!button.menu.isOpen, 'card closed after close-while-opening');

        // 6. Track change while closed and playing
        player.set('Metadata', song('oneA', 'One', 'Hollow Coast', sea));
        await wait(600);
        tracer.begin('track-change-closed-playing');
        tracer.mark('to-long');
        player.set('Metadata', song('two', 'The Longest Midnight Journey', 'Atlantic', wine));
        await wait(1100);
        tracer.mark('to-short');
        player.set('Metadata', song('three', 'Sol', 'Coast', sea));
        await wait(1100);
        tracer.end();

        // 7. Track change while closed and paused
        player.set('PlaybackStatus', new GLib.Variant('s', 'Paused'));
        await wait(1400);
        tracer.begin('track-change-closed-paused');
        tracer.mark('to-long-paused');
        player.set('Metadata', song('four', 'The Longest Midnight Journey', 'Atlantic', wine));
        await wait(1100);
        tracer.end();
        player.set('PlaybackStatus', new GLib.Variant('s', 'Playing'));
        await wait(600);

        // 8. Track change while open
        button.menu.open();
        await wait(1300);
        tracer.begin('track-change-open');
        tracer.mark('track-open');
        player.set('Metadata', song('five', 'Crimson Velvet', 'Velvet Studio', sea));
        await wait(1300);
        tracer.end();

        // 9. Drawers (open, close, interrupt)
        player2 = await startPlayer(song('b1', 'Evening Tide', 'Harbour', wine),
            {name: 'org.mpris.MediaPlayer2.qa2', identity: 'Radio'});
        await wait(700);
        expect(Boolean(notch._card._footer?.visible), 'app drawer toggle visible with 2 players');

        tracer.begin('drawer-open');
        tracer.mark('drawer-open');
        notch._card._openDrawer(true);
        await wait(850);
        tracer.end();

        tracer.begin('drawer-close');
        tracer.mark('drawer-close');
        notch._card._closeDrawer(true);
        await wait(700);
        tracer.end();

        tracer.begin('drawer-interrupt');
        tracer.mark('drawer-open');
        notch._card._openDrawer(true);
        await wait(110);
        tracer.mark('drawer-close');
        notch._card._closeDrawer(true);
        await wait(700);
        tracer.end();

        player2.close();
        player2 = null;
        button.menu.close(true);
        await wait(1400);

        // 10. Leave the clock
        tracer.begin('leave');
        tracer.mark('stop-player');
        player.close();
        player = null;
        await wait(900);
        tracer.end();
        expect(button.visible === false, 'button hidden after leave');

        tracer.save(`${OUT}/trace.json`);
        result.segments = Object.keys(tracer._segments);
        result.frameCounts = tracer.frameCounts();
        return result;
    } finally {
        tracer?.destroy();
        player2?.close();
        player?.close();
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
