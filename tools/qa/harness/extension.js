// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');

const OUT = GLib.getenv('HPQA_OUT');
const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);

const wait = ms => new Promise(resolve => GLib.timeout_add(
    GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));

async function shot(name) {
    const stream = Gio.File.new_for_path(`${OUT}/${name}.png`)
        .replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
}

/** Shell memory in MB after collecting garbage. Excludes graphics buffers. */
async function memory() {
    for (let i = 0; i < 2; i++) {
        System.gc();
        await wait(400);
    }
    return Number(/^Pss:\s+(\d+)/m.exec(read('/proc/self/smaps_rollup'))[1]) / 1024;
}

/**
 * Graphics memory the Shell's own buffers use, in MB, as the kernel reports it.
 * Null when the driver does not report it. Several file descriptors can share
 * one client, so each client is counted once.
 */
function graphics() {
    const clients = new Map();
    const dir = GLib.Dir.open('/proc/self/fdinfo', 0);
    for (let name = dir.read_name(); name !== null; name = dir.read_name()) {
        let text;
        try {
            text = read(`/proc/self/fdinfo/${name}`);
        } catch (_e) {
            continue;
        }
        const client = /^drm-client-id:\s*(\d+)/m.exec(text)?.[1];
        const totals = [...text.matchAll(/^drm-total-[^:]+:\s*(\d+)\s*(KiB|MiB)?/gm)];
        if (client && totals.length > 0) {
            clients.set(client, totals.reduce((sum, [, size, unit]) =>
                sum + Number(size) * ({KiB: 1024, MiB: 1048576}[unit] ?? 1), 0));
        }
    }
    dir.close();
    return clients.size === 0
        ? null : [...clients.values()].reduce((a, b) => a + b, 0) / 1048576;
}

/** CPU seconds the Shell has used so far. */
function cpu() {
    const fields = read('/proc/self/stat').split(') ')[1].split(' ');
    return (Number(fields[11]) + Number(fields[12])) / 100;
}

export default class QaHarness {
    enable() {
        this._run().catch(e => ({error: `${e}`, stack: e.stack})).then(result => {
            GLib.file_set_contents(`${OUT}/result.json`, JSON.stringify(result, null, 1));
            GLib.file_set_contents(`${OUT}/DONE`, '');
        });
    }

    disable() {}

    async _run() {
        const scene = await import(`./scenes/${GLib.getenv('HPQA_SCENE')}.js`);
        await wait(4000);
        Main.overview.hide();
        await wait(2000);
        return scene.default({wait, shot, memory, graphics, cpu});
    }
}
