// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {FrameReader, retryDelay, GOOD_RUN_MS} from './levelsLogic.js';

const READ_SIZE = 4096;
// The helper writes at most 60 frames a second. A helper that writes faster is
// read at this pace instead of flat out, so it cannot flood the shell with
// garbage. While GJS sweeps a major collection in slices, it drops every JS
// callback the main loop dispatches, this read included.
const MIN_READ_GAP_MS = 10;

function closeQuietly(stream) {
    try {
        if (!stream.is_closed())
            stream.close(null);
    } catch (_e) {
        // Nothing is left to release.
    }
}

function defaultSpawn(path, args) {
    const proc = Gio.Subprocess.new(
        [path, ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    const stream = proc.get_stdout_pipe();
    let lastStart = null;
    let delay = null;
    let reading = false;
    let killed = false;

    const read = (cancellable, resolve, reject) => {
        if (killed || cancellable?.is_cancelled()) {
            closeQuietly(stream);
            reject(new Error('stopped'));
            return;
        }
        lastStart = GLib.get_monotonic_time() / 1000;
        reading = true;
        try {
            stream.read_bytes_async(READ_SIZE, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                reading = false;
                try {
                    const bytes = s.read_bytes_finish(res);
                    if (killed || cancellable?.is_cancelled()) {
                        closeQuietly(s);
                        reject(new Error('stopped'));
                        return;
                    }
                    if (bytes.get_size() > 0) {
                        resolve(bytes.get_data());
                        return;
                    }
                    closeQuietly(s);
                    resolve(null);
                } catch (e) {
                    // A cancelled read is the first moment the pipe can be
                    // closed. Otherwise its descriptor waits for the GC.
                    closeQuietly(s);
                    reject(e);
                }
            });
        } catch (e) {
            reading = false;
            closeQuietly(stream);
            reject(e);
        }
    };

    return {
        readAsync(cancellable) {
            return new Promise((resolve, reject) => {
                if (killed || cancellable?.is_cancelled()) {
                    closeQuietly(stream);
                    reject(new Error('stopped'));
                    return;
                }
                const wait = lastStart === null ? 0
                    : lastStart + MIN_READ_GAP_MS - GLib.get_monotonic_time() / 1000;
                if (wait <= 0) {
                    read(cancellable, resolve, reject);
                    return;
                }
                const delayMs = Math.min(MIN_READ_GAP_MS, Math.max(1, Math.ceil(wait)));
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                    delay = null;
                    read(cancellable, resolve, reject);
                    return GLib.SOURCE_REMOVE;
                });
                delay = {id, reject};
            });
        },
        // SIGKILL, because a helper blocked on audio would ignore a polite wait.
        kill() {
            killed = true;
            if (delay) {
                const {id, reject} = delay;
                delay = null;
                GLib.Source.remove(id);
                // No read is pending, so the pipe can close now.
                closeQuietly(stream);
                reject(new Error('stopped'));
            } else if (!reading) {
                closeQuietly(stream);
            }
            proc.force_exit();
        },
    };
}

function defaultIsExecutable(path) {
    return GLib.file_test(path, GLib.FileTest.IS_REGULAR) &&
        GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE);
}

function defaultSetTimer(ms, fn) {
    return GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        fn();
        return GLib.SOURCE_REMOVE;
    });
}

export class Levels {
    /**
     * @param {object} options
     * @param {string} options.helperPath
     * @param {Function} [options.spawn] (path, args) => {readAsync, kill}
     * @param {Function} [options.isExecutable]
     * @param {Function} [options.setTimer] (ms, fn) => id
     * @param {Function} [options.clearTimer]
     * @param {Function} [options.now] milliseconds, monotonic
     */
    constructor({helperPath, spawn, isExecutable, setTimer, clearTimer, now} = {}) {
        this._path = typeof helperPath === 'string' ? helperPath : '';
        this._spawn = spawn ?? defaultSpawn;
        this._isExecutable = isExecutable ?? defaultIsExecutable;
        this._setTimer = setTimer ?? defaultSetTimer;
        this._clearTimer = clearTimer ?? (id => GLib.Source.remove(id));
        this._now = now ?? (() => GLib.get_monotonic_time() / 1000);

        this.values = new Float32Array(3);
        this._run = null;
        this._timer = null;
        this._wanted = false;
        this._failures = 0;
        this._destroyed = false;
        this._available = this._check();
    }

    get available() {
        return this._available;
    }

    get running() {
        return this._run !== null;
    }

    start() {
        if (this._destroyed)
            return;
        this._available = this._check();
        if (!this._available)
            return;
        if (this._run || this._timer !== null) {
            this._wanted = true;
            return;
        }
        this._wanted = true;
        this._failures = 0;
        this._launch();
    }

    stop() {
        this._wanted = false;
        this._cancelTimer();
        this._endRun();
        this.values.fill(0);
    }

    /** Reconnects after an output change. Never starts a helper that was off. */
    restart() {
        if (!this._wanted)
            return;
        this.stop();
        this.start();
    }

    destroy() {
        if (this._destroyed)
            return;
        this.stop();
        this._destroyed = true;
        this._spawn = null;
        this._isExecutable = null;
        this._setTimer = null;
        this._clearTimer = null;
        this._now = null;
    }

    _check() {
        if (!this._path)
            return false;
        try {
            return !!this._isExecutable(this._path);
        } catch (_e) {
            return false;
        }
    }

    _launch() {
        let proc;
        try {
            proc = this._spawn(this._path, []);
        } catch (_e) {
            this._scheduleRetry();
            return;
        }
        // Each process gets its own object, so a late callback from an old
        // one can be told apart by identity.
        const run = {
            proc,
            cancellable: new Gio.Cancellable(),
            reader: new FrameReader(),
            goodSince: null,
        };
        this._run = run;
        this._read(run);
    }

    _read(run) {
        let pending;
        try {
            pending = run.proc.readAsync(run.cancellable);
        } catch (_e) {
            this._onEnded(run);
            return;
        }
        Promise.resolve(pending).then(bytes => {
            if (this._run !== run)
                return;
            if (!bytes || bytes.length === 0) {
                this._onEnded(run);
                return;
            }
            const frame = run.reader.push(bytes);
            if (frame) {
                this.values[0] = frame[0];
                this.values[1] = frame[1];
                this.values[2] = frame[2];
                const now = this._now();
                if (run.goodSince === null)
                    run.goodSince = now;
                else if (now - run.goodSince >= GOOD_RUN_MS)
                    this._failures = 0;
            }
            this._read(run);
        }, () => {
            if (this._run === run)
                this._onEnded(run);
        });
    }

    _onEnded(run) {
        if (this._run !== run)
            return;
        this._endRun();
        this.values.fill(0);
        if (this._wanted)
            this._scheduleRetry();
    }

    _scheduleRetry() {
        this._failures++;
        const delay = retryDelay(this._failures);
        if (delay === null) {
            this._wanted = false;
            return;
        }
        this._timer = this._setTimer(delay, () => {
            this._timer = null;
            if (this._wanted && !this._destroyed && !this._run)
                this._launch();
        });
    }

    _cancelTimer() {
        if (this._timer === null)
            return;
        const id = this._timer;
        this._timer = null;
        this._clearTimer(id);
    }

    _endRun() {
        const run = this._run;
        if (!run)
            return;
        this._run = null;
        run.cancellable.cancel();
        try {
            run.proc.kill();
        } catch (_e) {
            // Already gone.
        }
    }
}
