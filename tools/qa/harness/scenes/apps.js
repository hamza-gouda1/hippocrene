// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Tapping the app link opens the app via Shell.AppSystem, falls back to MPRIS
// Raise only when no app is found, closes the card on activation, handles
// .desktop suffixes and stream-only apps, and uses plain text when neither is possible.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeCover, song, startPlayer} from '../fixtures.js';

const UUID = 'hippocrene@hamza-gouda';
const IFACE_ROOT = 'org.mpris.MediaPlayer2';
const ENABLED = 1;

export default async function ({wait, shot}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);
    const notch = () => extension()?.stateObj?._parts?.at(-1) ?? null;

    let dir = null;
    let player = null;
    const savedActivate = new Map();
    const appSys = Shell.AppSystem.get_default();
    const interceptApp = desktopId => {
        const app = appSys.lookup_app(desktopId);
        if (!app)
            return null;
        if (!savedActivate.has(app))
            savedActivate.set(app, app.activate.bind(app));
        const stat = {calls: 0};
        app.activate = () => {
            stat.calls++;
        };
        return {app, stat};
    };

    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2000);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);
        if (extension()?.state !== ENABLED)
            return result;

        const candidates = [];
        for (const pref of ['mpv.desktop', 'brave-browser.desktop', 'org.gnome.Nautilus.desktop']) {
            const app = appSys.lookup_app(pref);
            if (app)
                candidates.push(app);
        }
        if (candidates.length < 2) {
            for (const info of Gio.AppInfo.get_all()) {
                const id = info.get_id();
                if (!id || !id.endsWith('.desktop') || !info.should_show())
                    continue;
                const app = appSys.lookup_app(id);
                if (app && !candidates.includes(app))
                    candidates.push(app);
                if (candidates.length >= 2)
                    break;
            }
        }
        expect(candidates.length >= 2, `found >=2 Shell.App entries (got ${candidates.length})`);
        if (candidates.length < 2)
            return result;
        const app1 = candidates[0];
        const app2 = candidates[1];
        const id1 = app1.get_id();
        const id2 = app2.get_id();
        const name1 = app1.get_name() || 'QA Player One';
        const name2 = app2.get_name() || 'QA Player Two';

        dir = GLib.Dir.make_tmp('hpqa-apps-XXXXXX');
        const sea = makeCover(`${dir}/sea.png`, 0x0d4a58ff, 0xff9b7aff);

        // 1. DesktopEntry with CanRaise=false uses app.activate() and closes card
        player = await startPlayer(song('one', 'Harbour Song', 'Wave', sea), {
            identity: name1,
            entry: id1.replace(/\.desktop$/, ''),
        });
        await wait(2500);
        player.set('CanRaise', new GLib.Variant('b', false), {iface: IFACE_ROOT});
        await wait(300);

        const button = Main.panel.statusArea.hippocrene;
        const card = () => notch()._card;
        button.menu.open();
        await wait(900);
        expect(card()._appLink.visible === true && card()._appName.visible === false,
            'activatable desktop app shows link even when CanRaise=false');
        const qa = interceptApp(id1);
        let raiseCalls = 0;
        const origRaise = notch()._model.raise.bind(notch()._model);
        notch()._model.raise = () => {
            raiseCalls++;
            return origRaise();
        };
        await shot('apps-link');
        card()._appLink.emit('clicked', 1);
        await wait(400);
        expect((qa?.stat.calls ?? 0) === 1 && raiseCalls === 0 && !button.menu.isOpen,
            `tapping link activates app once without MPRIS Raise and closes card (act=${qa?.stat.calls}, raise=${raiseCalls}, open=${button.menu.isOpen})`);

        // 2. DesktopEntry ending with .desktop works too
        player.set('DesktopEntry', new GLib.Variant('s', id2), {iface: IFACE_ROOT});
        player.set('Identity', new GLib.Variant('s', name2), {iface: IFACE_ROOT});
        await wait(400);
        const fp = interceptApp(id2);
        button.menu.open();
        await wait(700);
        card()._appLink.emit('clicked', 1);
        await wait(400);
        expect((fp?.stat.calls ?? 0) === 1 && !button.menu.isOpen,
            `.desktop suffix resolves app and closes card (act=${fp?.stat.calls}, open=${button.menu.isOpen})`);

        // 3. No matching desktop app + CanRaise=true falls back to MPRIS Raise and closes card
        player.set('DesktopEntry', new GLib.Variant('s', 'no-such-app'), {iface: IFACE_ROOT});
        player.set('Identity', new GLib.Variant('s', 'Fallback Player'), {iface: IFACE_ROOT});
        player.set('CanRaise', new GLib.Variant('b', true), {iface: IFACE_ROOT});
        await wait(400);
        button.menu.open();
        await wait(700);
        expect(card()._appLink.visible === true && card()._appName.visible === false,
            'MPRIS-only CanRaise player shows app link');
        card()._appLink.emit('clicked', 1);
        await wait(400);
        expect(raiseCalls === 1 && !button.menu.isOpen,
            `fallback Raise called once and closes card (raise=${raiseCalls}, open=${button.menu.isOpen})`);

        // 4. Unknown desktop app + CanRaise=false shows plain text, not a link
        player.set('CanRaise', new GLib.Variant('b', false), {iface: IFACE_ROOT});
        await wait(400);
        button.menu.open();
        await wait(700);
        expect(card()._appLink.visible === false && card()._appName.visible === true &&
            card()._appName.text === 'Fallback Player',
        `unactivatable app renders plain text (link=${card()._appLink.visible}, nameVis=${card()._appName.visible})`);
        await shot('apps-plain');
        button.menu.close(false);
        await wait(300);

        // 5. Stream-only app (no MPRIS player) with appId activates app and closes card
        player.close();
        player = null;
        await wait(500);
        const mixer = extension().stateObj._parts.find(p => 'streams' in p && 'setVolume' in p);
        Object.defineProperty(mixer, 'streams', {
            get: () => [{id: 901, name: name1, appId: id1.replace(/\.desktop$/, ''),
                iconName: 'audio-x-generic', volume: 0.7, muted: false}],
            configurable: true,
        });
        mixer.emit('changed');
        await wait(500);
        expect(button.visible === true && card().isStream === true, 'stream-only source became active');
        button.menu.open();
        await wait(700);
        const qaStreamCallsBefore = qa?.stat.calls ?? 0;
        expect(card()._appLink.visible === true && card()._appName.visible === false,
            'stream-only source with known appId shows app link');
        card()._appLink.emit('clicked', 1);
        await wait(400);
        expect((qa?.stat.calls ?? 0) === qaStreamCallsBefore + 1 && !button.menu.isOpen,
            `stream-only app link activates app and closes card (delta=${(qa?.stat.calls ?? 0) - qaStreamCallsBefore}, open=${button.menu.isOpen})`);
        delete mixer.streams;
        mixer.emit('changed');
        await wait(300);

        notch()._model.raise = origRaise;
        return result;
    } finally {
        for (const [app, orig] of savedActivate)
            app.activate = orig;
        player?.close();
        if (dir)
            GLib.spawn_sync(null, ['rm', '-r', '--', dir], null, GLib.SpawnFlags.SEARCH_PATH, null);
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
    }
}
