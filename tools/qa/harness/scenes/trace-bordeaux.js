// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Per-frame trace scene for Bordeaux Aura (center notch open/close, menu-to-menu
// morph) and the Hippocrene<->Bordeaux handoff around `hippocrene-joined`.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {makeCover, song, startPlayer} from '../fixtures.js';
import {FrameTracer, driverOf, pacerFpsOf, r2, r3, stageRect} from '../trace.js';

const HIPPOCRENE = 'hippocrene@hamza-gouda';
const BORDEAUX_AURA = 'bordeaux-aura@hamza-gouda';
const ENABLED = 1;
const OUT = GLib.getenv('HPQA_OUT');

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
    const extension = uuid => Main.extensionManager.lookup(uuid);
    const getBxLiquid = () => extension(BORDEAUX_AURA)?.stateObj?._liquid ?? null;
    const getHpNotch = () => extension(HIPPOCRENE)?.stateObj?._parts?.at(-1) ?? null;

    const themeCss = GLib.getenv('HPQA_THEME_CSS');
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    let sheet = null;
    let dir = null;
    let player = null;
    let otherBtn = null;
    let tracer = null;
    const enabled = [];
    try {
        expect(Boolean(themeCss), 'HPQA_THEME_CSS provided');
        if (themeCss) {
            sheet = Gio.File.new_for_path(themeCss);
            theme.load_stylesheet(sheet);
            await wait(300);
        }

        for (const uuid of [BORDEAUX_AURA, HIPPOCRENE]) {
            expect(Boolean(extension(uuid)), `${uuid} installed in isolated session`);
            if (extension(uuid)) {
                Main.extensionManager.enableExtension(uuid);
                enabled.push(uuid);
            }
        }
        await wait(2500);
        for (const uuid of enabled) {
            expect(extension(uuid)?.state === ENABLED,
                `${uuid} enabled (${extension(uuid)?.error ?? extension(uuid)?.state})`);
        }
        const bxLiquid = getBxLiquid();
        const bxCenter = bxLiquid?._notches?.get('center') ?? null;
        const hpNotch = getHpNotch();
        expect(Boolean(bxCenter?.surface && hpNotch?._liquid), 'both liquid surfaces ready');
        if (!bxCenter?.surface || !hpNotch?._liquid)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-trace-bx-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);

        let bxProbe = null;
        let hpProbe = null;
        tracer = new FrameTracer({
            actor: Main.panel,
            sample: () => {
                const bl = getBxLiquid();
                const bc = bl?._notches?.get('center') ?? null;
                const bs = bc?.surface ?? null;
                const hn = getHpNotch();
                const hl = hn?._liquid ?? null;
                const cb = Main.panel._centerBox;
                let centerBgAlpha = null;
                if (cb?.get_stage?.()) {
                    try {
                        centerBgAlpha = cb.get_theme_node().get_background_color().alpha;
                    } catch {
                        centerBgAlpha = null;
                    }
                }

                const bu = bxProbe?.uniforms ?? {};
                const bxActor = stageRect(bs?.actor);
                const bxDrawnNotch = bxActor && Number.isFinite(bu.u_notch_w) ? {
                    x: r2(bxActor.x + bu.u_notch_x),
                    y: r2(bxActor.y + bu.u_notch_y),
                    w: r2(bu.u_notch_w),
                    h: r2(bu.u_notch_h),
                    r: r2(bu.u_notch_radius ?? 0),
                } : null;
                const bxDrawnBody = bxActor && Number.isFinite(bu.u_body_w) ? {
                    x: r2(bxActor.x + bu.u_body_x),
                    y: r2(bxActor.y + bu.u_body_y),
                    w: r2(bu.u_body_w),
                    h: r2(bu.u_body_h),
                    r: r2(bu.u_body_radius ?? 0),
                } : null;
                const bxBody = bs?._body;

                const hu = hpProbe?.uniforms ?? {};
                const hpActor = stageRect(hl?.actor);
                const hpDrawnNotch = hpActor && Number.isFinite(hu.u_notch_w) ? {
                    x: r2(hpActor.x + hu.u_notch_x),
                    y: r2(hpActor.y + hu.u_notch_y),
                    w: r2(hu.u_notch_w),
                    h: r2(hu.u_notch_h),
                    r: r2(hu.u_notch_h * 0.5),
                } : null;
                const hpDrawnBody = hpActor && Number.isFinite(hu.u_body_w) ? {
                    x: r2(hpActor.x + hu.u_body_x),
                    y: r2(hpActor.y + hu.u_body_y),
                    w: r2(hu.u_body_w),
                    h: r2(hu.u_body_h),
                    r: r2(Math.min(30, Math.min(hu.u_body_w, hu.u_body_h) * 0.5)),
                } : null;

                return {
                    centerBox: stageRect(cb),
                    centerClasses: cb?.get_style_class_name?.() ?? '',
                    centerBgAlpha,
                    panelRedirect: Main.panel?.offscreen_redirect ?? null,
                    bx: {
                        holderVis: Boolean(bc?.holder?.visible),
                        hasNotchClass: Boolean(bc?.anchor?.has_style_class_name?.('bordeaux-liquid-notch')),
                        hippocreneJoined: Boolean(bl?._hippocreneJoined),
                        actor: bxActor,
                        alloc: allocSize(bs?.actor),
                        uSize: Number.isFinite(bu.u_size_x)
                            ? [r2(bu.u_size_x), r2(bu.u_size_y)] : null,
                        hasBody: Number(bu.u_has_body ?? 0),
                        drawnNotch: bxDrawnNotch,
                        drawnBody: bxDrawnBody,
                        springBody: bxBody ? {
                            x: r2(bxBody.pos[0]),
                            y: r2(bxBody.pos[1]),
                            w: r2(bxBody.pos[2]),
                            h: r2(bxBody.pos[3]),
                        } : null,
                        springVel: bxBody ? [
                            r2(bxBody.vel[0]), r2(bxBody.vel[1]),
                            r2(bxBody.vel[2]), r2(bxBody.vel[3]),
                        ] : null,
                        motion: r3(bu.u_motion ?? bs?._motion ?? 0),
                        since: r3(bs?._since),
                        isOpen: Boolean(bs?.isOpen),
                        settled: Boolean(bxBody?.settled),
                        driver: driverOf(bs),
                        pacerFps: pacerFpsOf(bs),
                        drawCount: bxProbe?.draws ?? 0,
                        resizeCount: bxProbe?.resizes ?? 0,
                        paintCount: bxProbe?.paints ?? 0,
                        menuBox: stageRect(bc?.activeMenu?.box),
                        menuBinOpacity: bc?.activeMenu?._boxPointer?.bin?.opacity ?? null,
                        fallbackSlabs: bl?._fallbackBoxes?.size ?? 0,
                    },
                    hp: {
                        holderVis: Boolean(hn?._holder?.visible),
                        buttonVis: Boolean(hn?._button?.visible),
                        hasJoinedClass: Boolean(hn?._anchor?.has_style_class_name?.('hippocrene-joined')),
                        actor: hpActor,
                        alloc: allocSize(hl?.actor),
                        uSize: Number.isFinite(hu.u_size_x)
                            ? [r2(hu.u_size_x), r2(hu.u_size_y)] : null,
                        drawnNotch: hpDrawnNotch,
                        drawnBody: hpDrawnBody,
                        isOpen: Boolean(hl?.isOpen),
                        settled: Boolean(hl?._body?.settled),
                        driver: driverOf(hl),
                        pacerFps: pacerFpsOf(hl),
                        drawCount: hpProbe?.draws ?? 0,
                        resizeCount: hpProbe?.resizes ?? 0,
                        paintCount: hpProbe?.paints ?? 0,
                    },
                };
            },
        });
        bxProbe = tracer.probeLiquid('bx', bxCenter.surface);
        hpProbe = tracer.probeLiquid('hp', hpNotch._liquid);

        const dateMenu = Main.panel.statusArea.dateMenu;
        expect(Boolean(dateMenu?.menu), 'dateMenu ready');

        // 1. Bordeaux center notch open (Calendar)
        tracer.begin('bx-open');
        tracer.mark('bx-open');
        dateMenu.menu.open(true);
        await wait(1000);
        tracer.end();
        expect(dateMenu.menu.isOpen, 'calendar opened');

        // 2. Bordeaux center notch close
        tracer.begin('bx-close');
        tracer.mark('bx-close');
        dateMenu.menu.close(true);
        await wait(1000);
        tracer.end();
        expect(!dateMenu.menu.isOpen, 'calendar closed');

        // 3. Menu-to-menu morph inside #panelCenter
        otherBtn = new PanelMenu.Button(0.5, 'MorphOther', false);
        otherBtn.add_child(new St.Label({text: 'MorphOther'}));
        for (const label of ['Bordeaux Pour Reference', 'Item Two', 'Item Three', 'Item Four'])
            otherBtn.menu.addMenuItem(new PopupMenu.PopupMenuItem(label));
        Main.panel.addToStatusArea('hpqa-bx-morph', otherBtn, 1, 'center');
        await wait(450);

        dateMenu.menu.open(true);
        await wait(700);

        tracer.begin('bx-morph-a-to-b');
        tracer.mark('switch-to-other');
        otherBtn.menu.open(true);
        await wait(750);
        tracer.end();
        expect(otherBtn.menu.isOpen && !dateMenu.menu.isOpen, 'morph a->b opened otherBtn');

        tracer.begin('bx-morph-b-to-a');
        tracer.mark('switch-to-cal');
        dateMenu.menu.open(true);
        await wait(750);
        tracer.end();
        expect(dateMenu.menu.isOpen && !otherBtn.menu.isOpen, 'morph b->a opened dateMenu');

        dateMenu.menu.close(true);
        await wait(600);
        otherBtn.destroy();
        otherBtn = null;
        await wait(400);

        // 4. Handoff: Bordeaux -> Hippocrene join
        tracer.begin('bx-yield-join');
        tracer.mark('start-player');
        player = await startPlayer(song('one', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(1200);
        tracer.end();
        await wait(800);
        const button = Main.panel.statusArea.hippocrene;
        expect(button?.visible === true && bxLiquid._hippocreneJoined === true,
            'hippocrene joined and bordeaux yielded');

        // 5. Hippocrene open & close while Bordeaux is running
        tracer.begin('bx-hp-open');
        tracer.mark('hp-open');
        button.menu.open();
        await wait(1400);
        tracer.end();

        tracer.begin('bx-hp-close');
        tracer.mark('hp-close');
        button.menu.close(true);
        await wait(1400);
        tracer.end();

        // 6. Quick Settings panel offscreen_redirect contention check while Hippocrene is joined
        const qs = Main.panel.statusArea.quickSettings;
        if (qs?.menu) {
            tracer.begin('bx-qs-redirect');
            tracer.mark('qs-open');
            qs.menu.open(true);
            await wait(600);
            tracer.mark('qs-close');
            qs.menu.close(true);
            await wait(700);
            tracer.end();
        }

        // 7. Handoff: Hippocrene leave -> Bordeaux return
        tracer.begin('bx-yield-return');
        tracer.mark('stop-player');
        player.close();
        player = null;
        await wait(1000);
        tracer.end();
        expect(button.visible === false && bxLiquid._hippocreneJoined === false,
            'hippocrene left and bordeaux reclaimed center notch');

        // 8. Join and leave while Calendar is open
        dateMenu.menu.open(true);
        await wait(700);
        tracer.begin('bx-yield-calendar-open');
        tracer.mark('join-cal-open');
        player = await startPlayer(song('two', 'Glass Harbour', 'Hollow Coast', sea));
        await wait(900);
        tracer.mark('leave-cal-open');
        player.close();
        player = null;
        await wait(900);
        tracer.end();
        dateMenu.menu.close(true);
        await wait(600);

        tracer.save(`${OUT}/trace.json`);
        result.segments = Object.keys(tracer._segments);
        result.frameCounts = tracer.frameCounts();
        return result;
    } finally {
        tracer?.destroy();
        otherBtn?.destroy();
        player?.close();
        for (const uuid of enabled.reverse()) {
            if (extension(uuid)?.state === ENABLED)
                Main.extensionManager.disableExtension(uuid);
        }
        if (sheet)
            theme.unload_stylesheet(sheet);
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
    }
}
