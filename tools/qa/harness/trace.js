// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Non-invasive per-frame trace recorder for headless GNOME Shell QA scenes.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

const MAX_FRAMES_PER_SEGMENT = 500;
const MAX_SEGMENT_MS = 10_000;
const MAX_DRAW_EVENTS = 2000;
const MAX_TRACE_BYTES = 16 * 1024 * 1024;

export function r2(v) {
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

export function r3(v) {
    return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

export function stageRect(actor) {
    if (!actor || actor.is_destroyed?.() || !actor.mapped)
        return null;
    try {
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        if (!Number.isFinite(x) || !Number.isFinite(y) ||
            !Number.isFinite(w) || !Number.isFinite(h))
            return null;
        return {x: r2(x), y: r2(y), w: r2(w), h: r2(h)};
    } catch {
        return null;
    }
}

export function driverOf(surface) {
    if (!surface)
        return 'none';
    if (surface._timeline?.is_playing?.())
        return 'timeline';
    if (surface._timerId)
        return 'timer';
    return 'idle';
}

export function pacerFpsOf(surface) {
    const iv = surface?._pacer?._interval;
    return Number.isFinite(iv) && iv > 0 ? r2(1e6 / iv) : null;
}

export class FrameTracer {
    constructor({actor, sample}) {
        this._sample = sample;
        this._segments = {};
        this._active = null;
        this._prevUs = 0;
        this._idleId = 0;
        this._segTimerId = 0;
        this._probes = new Map();
        this._restores = [];
        this._timeline = new Clutter.Timeline({
            actor,
            duration: 1000,
            repeat_count: -1,
        });
        this._frameId = this._timeline.connect('new-frame', () => this._onFrame());
    }

    probeLiquid(key, liquidObj) {
        if (!liquidObj || this._probes.has(key))
            return null;
        const state = {
            uniforms: Object.create(null),
            draws: 0,
            resizes: 0,
            paints: 0,
            drawUs: [],
        };
        this._probes.set(key, state);

        const fx = liquidObj._effect;
        if (fx && typeof fx.setScalar === 'function') {
            const origSetScalar = fx.setScalar;
            fx.setScalar = function (name, value) {
                state.uniforms[name] = value;
                if (name === 'u_opacity')
                    state.paints++;
                return origSetScalar.call(this, name, value);
            };
            this._restores.push(() => {
                if (fx.setScalar !== origSetScalar)
                    fx.setScalar = origSetScalar;
            });
        }

        if (typeof liquidObj._draw === 'function') {
            const origDraw = liquidObj._draw;
            const tracer = this;
            liquidObj._draw = function (...args) {
                state.draws++;
                if (tracer._active && state.drawUs.length < MAX_DRAW_EVENTS)
                    state.drawUs.push(GLib.get_monotonic_time());
                return origDraw.apply(this, args);
            };
            this._restores.push(() => {
                if (liquidObj._draw !== origDraw)
                    liquidObj._draw = origDraw;
            });
        }

        if (typeof liquidObj._resize === 'function') {
            const origResize = liquidObj._resize;
            liquidObj._resize = function (...args) {
                state.resizes++;
                return origResize.apply(this, args);
            };
            this._restores.push(() => {
                if (liquidObj._resize !== origResize)
                    liquidObj._resize = origResize;
            });
        }
        return state;
    }

    probeFlight(key, flightObj) {
        if (!flightObj || this._probes.has(key))
            return null;
        const state = {
            uniforms: Object.create(null),
            draws: 0,
            resizes: 0,
            paints: 0,
            drawUs: [],
        };
        this._probes.set(key, state);
        if (typeof flightObj._apply === 'function') {
            const origApply = flightObj._apply;
            const tracer = this;
            flightObj._apply = function (...args) {
                const ok = origApply.apply(this, args);
                if (ok) {
                    state.draws++;
                    if (tracer._active && state.drawUs.length < MAX_DRAW_EVENTS)
                        state.drawUs.push(GLib.get_monotonic_time());
                }
                return ok;
            };
            this._restores.push(() => {
                if (flightObj._apply !== origApply)
                    flightObj._apply = origApply;
            });
        }
        return state;
    }

    probe(key) {
        return this._probes.get(key) ?? null;
    }

    _takeSample() {
        try {
            return this._sample() ?? {};
        } catch (e) {
            return {sampleError: `${e}`};
        }
    }

    _clearIdle() {
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
    }

    _clearSegTimer() {
        if (this._segTimerId) {
            GLib.source_remove(this._segTimerId);
            this._segTimerId = 0;
        }
    }

    _onFrame() {
        if (!this._active || this._idleId)
            return;
        const tickUs = GLib.get_monotonic_time();
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleId = 0;
            this._record(tickUs);
            return GLib.SOURCE_REMOVE;
        });
    }

    _record(tickUs) {
        const seg = this._active;
        if (!seg || seg.frames.length >= MAX_FRAMES_PER_SEGMENT)
            return;
        const tMs = r3((tickUs - seg.startUs) / 1000);
        const dtMs = this._prevUs ? r3((tickUs - this._prevUs) / 1000) : 0;
        this._prevUs = tickUs;
        seg.frames.push({
            tMs,
            dtMs,
            painted: true,
            ...this._takeSample(),
        });
    }

    begin(name, meta = {}) {
        if (this._active)
            this.end();
        this._clearIdle();
        this._clearSegTimer();
        const startUs = GLib.get_monotonic_time();
        this._prevUs = 0;
        for (const p of this._probes.values())
            p.drawUs = [];
        const seg = {
            name,
            meta,
            startUs,
            events: [],
            frames: [],
            drawEvents: {},
        };
        this._active = seg;
        seg.frames.push({
            tMs: 0,
            dtMs: 0,
            painted: false,
            event: 'begin',
            ...this._takeSample(),
        });
        if (this._timeline && !this._timeline.is_playing())
            this._timeline.start();
        this._segTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MAX_SEGMENT_MS, () => {
            this._segTimerId = 0;
            this.end();
            return GLib.SOURCE_REMOVE;
        });
    }

    mark(label, extra = null) {
        const seg = this._active;
        if (!seg)
            return;
        const nowUs = GLib.get_monotonic_time();
        seg.events.push({
            tMs: r3((nowUs - seg.startUs) / 1000),
            label,
            ...(extra ?? {}),
        });
    }

    end() {
        this._clearIdle();
        this._clearSegTimer();
        if (this._timeline?.is_playing?.())
            this._timeline.stop();
        const seg = this._active;
        if (!seg)
            return null;
        this._active = null;
        for (const [key, p] of this._probes.entries()) {
            seg.drawEvents[key] = p.drawUs.map(us => r3((us - seg.startUs) / 1000));
            p.drawUs = [];
        }
        this._segments[seg.name] = {
            meta: seg.meta,
            events: seg.events,
            frames: seg.frames,
            drawEvents: seg.drawEvents,
        };
        return this._segments[seg.name];
    }

    frameCounts() {
        const counts = {};
        for (const [name, seg] of Object.entries(this._segments))
            counts[name] = seg.frames.length;
        return counts;
    }

    save(path) {
        const json = JSON.stringify({segments: this._segments});
        if (json.length > MAX_TRACE_BYTES)
            throw new Error(`trace output exceeds ${MAX_TRACE_BYTES} bytes (${json.length})`);
        GLib.file_set_contents(path, json);
    }

    destroy() {
        this._active = null;
        this._clearIdle();
        this._clearSegTimer();
        if (this._timeline) {
            if (this._timeline.is_playing())
                this._timeline.stop();
            if (this._frameId)
                this._timeline.disconnect(this._frameId);
            this._frameId = 0;
            this._timeline.actor = null;
            this._timeline = null;
        }
        for (const restore of this._restores.splice(0).reverse()) {
            try {
                restore();
            } catch {
                // Object already destroyed.
            }
        }
        this._probes.clear();
    }
}
