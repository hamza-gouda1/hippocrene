// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Compatibility scene parameterized by environment (2x scale, fractional scale
// probe, RTL, 2 monitors): tests long title, missing cover, 3 players, overview,
// fullscreen panel hide (0 fps), lock-style disable/enable recovery, clock and
// neighbouring indicators.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;

function dbusCall(busName, path, iface, method, params) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            busName,
            path,
            iface,
            method,
            params,
            null,
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

async function probeFractionalScale(scale, wait) {
    try {
        const res = await dbusCall(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            'GetCurrentState',
            null
        );
        const [serial, monitors, logicalMonitors] = res.deep_unpack();
        if (!logicalMonitors?.length || !monitors?.length)
            return {supported: false, reason: 'no logical monitors'};
        const lm = logicalMonitors[0];
        const firstSpec = lm[5][0];
        const connector = firstSpec[0];
        const monitorObj = monitors.find(m => m[0][0] === connector);
        const curModeEntry = monitorObj?.[1]?.find(md => md[6]?.['is-current']);
        const curMode = curModeEntry?.[0];
        const supportedScales = curModeEntry?.[5] ?? [];
        if (!curMode)
            return {supported: false, reason: 'no current mode'};
        const updatedMonitors = logicalMonitors.map((entry, idx) => {
            const [lx, ly, ls, lt, lp, specs] = entry;
            const conns = specs.map(([c]) => {
                const mo = monitors.find(m => m[0][0] === c);
                const cm = mo?.[1]?.find(md => md[6]?.['is-current'])?.[0] ?? curMode;
                return [c, cm, {}];
            });
            return [lx, ly, idx === 0 ? scale : ls, lt, lp, conns];
        });
        await dbusCall(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            'ApplyMonitorsConfig',
            new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, updatedMonitors, {}])
        );
        await wait(800);
        const after = await dbusCall(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            'GetCurrentState',
            null
        );
        const [, , afterLogical] = after.deep_unpack();
        const pm = Main.layoutManager.primaryMonitor;
        return {
            supported: true,
            requested: scale,
            supportedScales,
            appliedLogicalScale: afterLogical?.[0]?.[2] ?? null,
            primaryMonitor: pm ? {x: pm.x, y: pm.y, width: pm.width, height: pm.height} : null,
        };
    } catch (e) {
        return {supported: false, reason: `${e.message ?? e}`};
    }
}

export default async function ({wait, shot}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);
    const notch = () => extension()?.stateObj?._parts?.at(-1) ?? null;

    const wantRtl = GLib.getenv('HPQA_RTL') === '1';
    const wantFrac = GLib.getenv('HPQA_PROBE_FRACTIONAL') === '1';
    const players = [];
    let dir = null;
    let other = null;
    let jpId = 0;
    try {
        if (wantFrac)
            result.fractional = await probeFractionalScale(1.25, wait);

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        result.scaleFactor = scale;
        result.monitors = Main.layoutManager.monitors.length;
        result.textDirection = Clutter.get_default_text_direction();
        if (wantRtl) {
            expect(result.textDirection === Clutter.TextDirection.RTL,
                `native RTL text direction active (${result.textDirection})`);
        }

        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        dir = GLib.Dir.make_tmp('hpqa-compat-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);
        const wine = makeCover(`${dir}/wine.png`, 0x9e2a47ff, 0xf0c987ff);

        // 1. No cover + very long title
        const p1 = await startPlayer(song(
            'one',
            'The Extraordinarily Lengthy and Unreasonably Verbose Symphony Title That Continues Onward Without Stopping',
            'A Patient Ensemble',
            ''
        ), {name: 'org.mpris.MediaPlayer2.CompatOne', identity: 'Harmony', entry: 'harmony'});
        players.push(p1);
        await wait(3000);

        const button = Main.panel.statusArea.hippocrene;
        expect(button?.visible === true, 'notch visible without cover');
        expect(notch()._title.width <= 148 * scale + 2,
            `long title stays bounded in notch (${notch()._title.width} <= ${148 * scale + 2})`);

        button.menu.open();
        await wait(1000);
        expect(notch()._card._title.get_transformed_size()[1] <= 3 * 42 * scale,
            'long title wraps within 3 lines on card');
        const mon = Main.layoutManager.primaryMonitor;
        const [cx, cy] = notch()._card.actor.get_transformed_position();
        const [cw] = notch()._card.actor.get_transformed_size();
        expect(cx >= mon.x && cx + cw <= mon.x + mon.width && cy >= Main.panel.height,
            `card stays on primary monitor (${cx}..${cx + cw} within ${mon.x}..${mon.x + mon.width})`);
        await shot('compat-nocover');
        button.menu.close(true);
        await wait(800);

        // 2. Real cover + three simultaneous players
        p1.set('Metadata', song('two', 'Glass Harbour', 'Hollow Coast', sea));
        const p2 = await startPlayer(song('v1', 'Autumn Leaves', 'Bill Evans', wine),
            {name: 'org.mpris.MediaPlayer2.CompatTwo', identity: 'Opera', entry: 'opera'});
        const p3 = await startPlayer(song('v2', 'ضوء آخر الليل', 'شارع البحر', wine),
            {name: 'org.mpris.MediaPlayer2.CompatThree', identity: 'Symphony', entry: 'symphony'});
        players.push(p2, p3);
        await wait(2500);

        expect(notch()._card._sources.entries.length === 3,
            `sees all 3 players (${notch()._card._sources.entries.length})`);
        button.menu.open();
        await wait(1200);
        expect(notch()._card._footer.visible && notch()._card._footerLabel.text === '3 apps',
            `footer shows 3 apps (${notch()._card._footerLabel.text})`);
        const closedCardH = notch()._card.actor.get_transformed_size()[1];
        notch()._card._footer.emit('clicked', 0);
        await wait(800);
        expect(notch()._card._rows.size === 3, 'drawer opens with 3 player rows');
        const card = notch()._card;
        const liq = notch()._liquid;
        const cardSize = card.actor.get_transformed_size();
        const cardPref = card.actor.get_preferred_height(card.actor.width);
        const drawerSize = card._drawer.get_transformed_size();
        const drawerBoxSize = card._drawerBox.get_transformed_size();
        const drawerBoxPref = card._drawerBox.get_preferred_height(
            card.actor.width - 2 * Math.round(18 * scale));
        const liqBody = Array.from(liq._body.pos);
        result.drawerGeom = {
            cardSize,
            cardPref,
            drawerSize,
            drawerHeightProp: card._drawer.height,
            drawerBoxSize,
            drawerBoxPref,
            menuBoxSize: button.menu.box.get_transformed_size(),
            menuActorSize: button.menu.actor.get_transformed_size(),
            liquidCard: liq._card ? {...liq._card} : null,
            liquidBody: liqBody,
            liquidActorSize: liq.actor.get_transformed_size(),
        };
        expect(drawerSize[1] >= drawerBoxPref[1] - 2,
            `drawer reached full natural height (${drawerSize[1]} >= ${drawerBoxPref[1] - 2})`);
        expect(Math.abs(cardSize[1] - cardPref[1]) <= 2,
            `card allocated full height (${cardSize[1]} vs ${cardPref[1]})`);
        expect(liq._card && Math.abs(liq._card.height - cardSize[1]) <= 2,
            `liquid target matches open card height (${liq._card?.height} vs ${cardSize[1]})`);
        expect(Math.abs(liqBody[3] - cardSize[1]) <= 4,
            `liquid body settled to open card height (${liqBody[3]} vs ${cardSize[1]})`);
        await shot('compat-open');
        notch()._card._footer.emit('clicked', 0);
        await wait(700);
        expect(card._rows.size === 0 && !card._drawer.visible, 'drawer closes cleanly');
        expect(liq._card && Math.abs(liq._card.height - closedCardH) <= 2,
            `liquid target shrinks back on drawer close (${liq._card?.height} vs ${closedCardH})`);
        expect(Math.abs(liq._body.pos[3] - closedCardH) <= 4,
            `liquid body shrinks back on drawer close (${liq._body.pos[3]} vs ${closedCardH})`);

        // 3. Calendar + neighbour alongside notch (including a late child-added
        // handler that re-inserts dateMenu at index 0, like Just Perfection)
        const clock = Main.panel.statusArea.dateMenu;
        const centerBox = Main.panel._centerBox;
        const hookLateDateMenuFirst = () => {
            if (jpId)
                centerBox.disconnect(jpId);
            jpId = centerBox.connect('child-added', () => {
                const dmActor = clock.container;
                if (dmActor.get_parent() !== centerBox || centerBox.get_first_child() === dmActor)
                    return;
                centerBox.disconnect(jpId);
                jpId = 0;
                centerBox.remove_child(dmActor);
                centerBox.insert_child_at_index(dmActor, 0);
                hookLateDateMenuFirst();
            });
        };
        hookLateDateMenuFirst();

        clock.menu.open();
        await wait(600);
        expect(clock.menu.isOpen && !button.menu.isOpen, 'calendar opens and closes card');
        clock.menu.close(true);
        await wait(400);

        other = new PanelMenu.Button(0.5, 'Other', true);
        other.add_child(new St.Label({text: 'Other', y_align: Clutter.ActorAlign.CENTER}));
        Main.panel.addToStatusArea('hpqa-compat-neighbour', other, 0, 'center');
        await wait(600);
        expect(centerBox.get_first_child() === notch()._holder,
            'liquid holder stays at index 0 behind dateMenu and neighbour');
        expect(Math.abs(notch()._liquid._notch.width - centerBox.width) < 1,
            'notch includes neighbouring indicator');
        other.destroy();
        other = null;
        await wait(400);
        await shot('compat-closed');

        // 4. Overview mode
        Main.overview.show();
        await wait(800);
        expect(button.visible, 'notch stays visible in Overview');
        button.menu.open();
        await wait(900);
        await shot('compat-overview');
        button.menu.close(true);
        await wait(700);
        Main.overview.hide();
        await wait(600);

        // 5. Fullscreen simulation: panel hidden unmaps notch & stops liquid (0 fps)
        Main.panel.visible = false;
        await wait(300);
        expect(!notch()._liquid._timeline.is_playing() && notch()._liquid._timerId === 0,
            'fullscreen hidden panel stops liquid completely (0 fps)');
        Main.panel.visible = true;
        await wait(400);
        expect(notch()._liquid._timerId !== 0 || notch()._liquid._timeline.is_playing(),
            'liquid resumes when returning from fullscreen');

        // 6. Lock-style disable/enable cycle while open
        button.menu.open();
        await wait(600);
        Main.extensionManager.disableExtension(UUID);
        await wait(500);
        expect(Main.panel.statusArea.hippocrene === undefined &&
            !Main.panel._centerBox.has_style_class_name('hippocrene-joined'),
        'lock-style disable cleans panel completely');
        Main.extensionManager.enableExtension(UUID);
        await wait(2500);
        expect(extension()?.state === ENABLED && Main.panel.statusArea.hippocrene?.visible === true,
            'unlock-style re-enable restores active notch and player');
        expect(centerBox.get_first_child() === notch()?._holder,
            'liquid holder remains at index 0 after re-enable with late dateMenu re-insertion');

        return result;
    } finally {
        if (jpId)
            Main.panel._centerBox.disconnect(jpId);
        Main.panel.visible = true;
        Main.overview.hide();
        other?.destroy();
        for (const p of players)
            p.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
    }
}
