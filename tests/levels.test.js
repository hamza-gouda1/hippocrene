// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import System from 'system';

import {Levels} from '../extension/lib/levels.js';
import {check, equal, finish, sleep, until} from './support/check.js';

// ---- Fake process control: no real time, no real processes ----------------

class FakeProc {
    constructor() {
        this.killed = 0;
        this._pending = null;
    }

    readAsync(cancellable) {
        return new Promise((resolve, reject) => {
            this._pending = {resolve, reject};
            cancellable.connect(() => reject(new Error('cancelled')));
        });
    }

    kill() {
        this.killed++;
    }

    send(bytes) {
        const p = this._pending;
        this._pending = null;
        p?.resolve(Uint8Array.from(bytes));
    }

    eof() {
        const p = this._pending;
        this._pending = null;
        p?.resolve(null);
    }
}

function rig(extra = {}) {
    const t = {procs: [], timers: new Map(), nextId: 1, clock: 0, spawnError: false};
    t.levels = new Levels({
        helperPath: '/fake/helper',
        isExecutable: () => true,
        spawn: () => {
            if (t.spawnError)
                throw new Error('no');
            const p = new FakeProc();
            t.procs.push(p);
            return p;
        },
        setTimer: (ms, fn) => {
            const id = t.nextId++;
            t.timers.set(id, {ms, fn});
            return id;
        },
        clearTimer: id => t.timers.delete(id),
        now: () => t.clock,
        ...extra,
    });
    t.fire = () => {
        const [id, timer] = [...t.timers][0];
        t.timers.delete(id);
        timer.fn();
    };
    return t;
}

const tick = () => sleep(5);

// ---- Fake-process tests ----------------------------------------------------

{
    const t = rig({helperPath: undefined});
    check(!t.levels.available, 'no path is unavailable');
    t.levels.start();
    check(!t.levels.running && t.procs.length === 0, 'unavailable start does nothing');
    t.levels.destroy();
}
{
    const t = rig({isExecutable: () => false});
    check(!t.levels.available, 'not executable is unavailable');
    t.levels.start();
    check(t.procs.length === 0, 'not executable never spawns');
    const u = rig({isExecutable: () => { throw new Error('x'); }});
    check(!u.levels.available, 'throwing check is unavailable');
}

{
    const t = rig();
    check(t.levels.available && !t.levels.running, 'idle');
    t.levels.start();
    t.levels.start();
    check(t.procs.length === 1 && t.levels.running, 'start while running spawns once');
    t.procs[0].send([255, 0, 255]);
    await tick();
    equal([...t.levels.values], [1, 0, 1], 'values arrive');
    const same = t.levels.values;
    t.procs[0].send([0, 255, 0]);
    await tick();
    check(t.levels.values === same, 'values array is reused');
    t.levels.stop();
    check(!t.levels.running && t.procs[0].killed === 1, 'stop kills');
    equal([...t.levels.values], [0, 0, 0], 'stop zeroes values');
    t.levels.destroy();
    t.levels.destroy();
    t.levels.start();
    check(t.procs.length === 1, 'start after destroy does nothing');
}

{   // stop during pending read, then immediate start: stale callback is ignored
    const t = rig();
    t.levels.start();
    const old = t.procs[0];
    const oldPending = old._pending;
    t.levels.stop();
    t.levels.start();
    check(t.procs.length === 2, 'second process');
    oldPending.resolve(Uint8Array.of(255, 255, 255));
    await tick();
    equal([...t.levels.values], [0, 0, 0], 'stale data ignored');
    oldPending.resolve(null);
    await tick();
    check(t.levels.running && t.timers.size === 0, 'stale EOF does not affect new run');
    t.procs[1].send([0, 255, 0]);
    await tick();
    equal([...t.levels.values], [0, 1, 0], 'new run works');
    t.levels.destroy();
}

{   // backoff 1, 2, 4 then give up; stop during backoff; restart
    const t = rig();
    t.levels.start();
    for (const ms of [1000, 2000, 4000]) {
        t.procs.at(-1).eof();
        await tick();
        check(!t.levels.running, 'not running during backoff');
        equal([...t.timers.values()].map(x => x.ms), [ms], `backoff ${ms}`);
        t.fire();
    }
    t.procs.at(-1).eof();
    await tick();
    check(t.timers.size === 0 && !t.levels.running, 'gives up after three retries');
    check(t.procs.length === 4, 'four processes in total');
    t.levels.start();
    check(t.levels.running && t.procs.length === 5, 'start after giving up works');
    t.procs.at(-1).eof();
    await tick();
    equal([...t.timers.values()].map(x => x.ms), [1000], 'count restarted');
    t.levels.stop();
    check(t.timers.size === 0, 'stop clears backoff timer');
    t.levels.destroy();
}

{   // a minute of good frames resets the count
    const t = rig();
    t.levels.start();
    t.procs.at(-1).eof();
    await tick();
    t.fire();
    t.procs.at(-1).send([1, 2, 3]);
    await tick();
    t.clock = 61000;
    t.procs.at(-1).send([1, 2, 3]);
    await tick();
    t.procs.at(-1).eof();
    await tick();
    equal([...t.timers.values()].map(x => x.ms), [1000], 'reset after good minute');
    t.levels.destroy();
    check(t.timers.size === 0, 'destroy clears timers');
}

{   // spawn throws: retries, never throws out
    const t = rig();
    t.spawnError = true;
    t.levels.start();
    check(!t.levels.running && t.timers.size === 1, 'spawn failure schedules retry');
    t.spawnError = false;
    t.fire();
    check(t.levels.running, 'retry succeeds');
    t.levels.destroy();
}

{   // restart and read failure
    const t = rig();
    t.levels.start();
    t.levels.restart();
    check(t.procs.length === 2 && t.procs[0].killed === 1, 'restart replaces process');
    t.procs[1]._pending.reject(new Error('io'));
    await tick();
    check(!t.levels.running && t.timers.size === 1, 'read error counts as exit');
    t.levels.destroy();
}

// ---- Real processes -------------------------------------------------------

const dir = GLib.dir_make_tmp('hippocrene-levels-XXXXXX');

function script(name, body) {
    const path = `${dir}/${name}`;
    GLib.file_set_contents(path, `#!/bin/sh\n${body}\n`);
    GLib.chmod(path, 0o755);
    return path;
}

function alive(pid) {
    return GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS);
}

function readPid(file) {
    return parseInt(new TextDecoder().decode(GLib.file_get_contents(file)[1]).trim(), 10);
}

function realLevels(path, extra = {}) {
    return new Levels({helperPath: path, ...extra});
}

{
    const l = realLevels(`${dir}/missing`);
    check(!l.available, 'real: missing helper');
    l.start();
    check(!l.running, 'real: missing helper does not run');
    const plain = `${dir}/plain`;
    GLib.file_set_contents(plain, 'x');
    check(!realLevels(plain).available, 'real: non-executable file');
    check(!realLevels(dir).available, 'real: directory');
}

{   // steady output, then a stop that must end a process blocked without output
    const pidFile = `${dir}/pid1`;
    const path = script('steady', `echo $$ > ${pidFile}\nprintf '\\377\\000\\177'\nexec sleep 1000`);
    const l = realLevels(path);
    check(l.available, 'real: available');
    l.start();
    const ok = await until(() => l.values[0] === 1);
    check(ok, 'real: frame received');
    equal([l.values[1], Math.round(l.values[2] * 255)], [0, 127], 'real: frame values');
    const pid = readPid(pidFile);
    check(alive(pid), 'real: helper alive');
    l.stop();
    check(await until(() => !alive(pid)), 'real: blocked helper really exits on stop');
    equal([...l.values], [0, 0, 0], 'real: zero after stop');
    l.destroy();
    l.destroy();
}

{   // blocks without any output at all
    const pidFile = `${dir}/pid2`;
    const path = script('silent', `echo $$ > ${pidFile}\nexec sleep 1000`);
    const l = realLevels(path);
    l.start();
    await until(() => GLib.file_test(pidFile, GLib.FileTest.EXISTS));
    await sleep(100);
    const pid = readPid(pidFile);
    l.destroy();
    check(await until(() => !alive(pid)), 'real: silent helper killed by destroy');
}

{   // crashes at once: retried with injected timers, then gives up
    const path = script('crash', 'exit 3');
    const timers = [];
    const l = realLevels(path, {
        setTimer: (ms, fn) => {
            timers.push({ms, fn});
            return timers.length;
        },
        clearTimer: () => {},
    });
    l.start();
    for (let i = 0; i < 3; i++) {
        check(await until(() => timers.length === i + 1), `real: crash ${i + 1} schedules retry`);
        timers[i].fn();
    }
    check(await until(() => !l.running && timers.length === 3), 'real: gives up');
    await sleep(100);
    equal(timers.map(x => x.ms), [1000, 2000, 4000], 'real: backoff delays');
    l.destroy();
}

{   // floods stdout: the main loop stays responsive and stop still works
    const pidFile = `${dir}/pid3`;
    const path = script('flood', `echo $$ > ${pidFile}\nexec yes '#'`);
    const l = realLevels(path);
    l.start();
    let ticks = 0;
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
        ticks++;
        return GLib.SOURCE_CONTINUE;
    });
    await sleep(300);
    GLib.Source.remove(id);
    check(ticks >= 10, `real: loop responsive during flood (${ticks} ticks)`);
    check(l.values[0] > 0, 'real: flood produced values');
    const pid = readPid(pidFile);
    l.stop();
    check(await until(() => !alive(pid)), 'real: flooding helper exits on stop');
    l.destroy();
}

{   // a burst faster than 60 fps is read at a bounded pace (~10 ms per 4 KiB)
    const path = script('burst', "dd if=/dev/zero bs=4096 count=12 2>/dev/null | tr '\\0' '#'");
    const l = realLevels(path, {
        setTimer: () => 1,
        clearTimer: () => {},
    });
    const t0 = GLib.get_monotonic_time() / 1000;
    l.start();
    check(await until(() => !l.running, 3000), 'real: burst helper reaches EOF');
    const elapsed = GLib.get_monotonic_time() / 1000 - t0;
    check(elapsed >= 80, `real: burst reads are paced (${Math.round(elapsed)} ms)`);
    l.destroy();
}

{   // stop then start right away with real processes
    const path = script('quick', `printf '\\000\\377\\000'\nexec sleep 1000`);
    const l = realLevels(path);
    l.start();
    l.stop();
    l.start();
    check(await until(() => l.values[1] === 1), 'real: restart after immediate stop');
    l.destroy();
}

{   // an output change must never turn listening on
    const t = rig();
    t.levels.restart();
    check(t.procs.length === 0 && !t.levels.running, 'restart before start stays off');
    t.levels.start();
    t.levels.stop();
    t.levels.restart();
    check(t.procs.length === 1 && !t.levels.running, 'restart after stop stays off');
    t.levels.destroy();
    t.levels.restart();
    check(t.procs.length === 1, 'restart after destroy stays off');
}

{   // pipes close when the helper stops, not when the garbage collector runs
    const openFds = () => {
        const dirEnum = GLib.Dir.open('/proc/self/fd', 0);
        try {
            let n = 0;
            while (dirEnum.read_name() !== null)
                n++;
            return n;
        } finally {
            dirEnum.close();
        }
    };
    const childCount = () => {
        let total = 0;
        let taskDir;
        try {
            taskDir = GLib.Dir.open('/proc/self/task', 0);
        } catch (_e) {
            return 0;
        }
        try {
            for (let tid = taskDir.read_name(); tid !== null; tid = taskDir.read_name()) {
                try {
                    const [, bytes] = GLib.file_get_contents(`/proc/self/task/${tid}/children`);
                    const text = new TextDecoder().decode(bytes).trim();
                    if (text)
                        total += text.split(/\s+/).length;
                } catch (_e) {
                    // Thread may exit while scanning /proc/self/task.
                }
            }
        } finally {
            taskDir.close();
        }
        return total;
    };
    const l = realLevels(script('fds', 'exec sleep 1000'));
    l.start();
    l.stop();
    await sleep(100);
    const before = openFds();
    for (let i = 0; i < 25; i++) {
        l.start();
        l.stop();
    }
    const settled = await until(() => openFds() <= before + 2);
    check(settled, `real: 25 restarts leave no open pipes (${before} -> ${openFds()})`);

    const flood = realLevels(script('flood-fds', "exec yes '#'"));
    const beforeFlood = openFds();
    let floodFrames = 0;
    for (let i = 0; i < 25; i++) {
        flood.start();
        if (await until(() => flood.values[0] > 0))
            floodFrames++;
        flood.stop();
    }
    check(floodFrames === 25, `real: flooding helper produced frames on all 25 cycles (${floodFrames}/25)`);
    const floodSettled = await until(() => openFds() <= beforeFlood + 2 && childCount() === 0, 5000);
    check(floodSettled && openFds() <= beforeFlood + 2 && childCount() === 0,
        `real: 25 flooding restarts leave no open pipes or children (${beforeFlood} -> ${openFds()}, children=${childCount()})`);
    flood.destroy();

    // 1,000-cycle soak: finish any incremental SpiderMonkey sweep synchronously before yielding.
    for (let batch = 0; batch < 20; batch++) {
        for (let i = 0; i < 50; i++) {
            l.start();
            l.stop();
        }
        System.gc();
        await sleep(10);
    }
    const soaked = await until(() => openFds() <= before + 2 && childCount() === 0, 5000);
    check(soaked && openFds() <= before + 2 && childCount() === 0,
        `real: 1000 restarts leave no open pipes or children (${before} -> ${openFds()}, children=${childCount()})`);
    l.destroy();
}

GLib.spawn_command_line_sync(`rm -rf ${dir}`);

finish('levels');
