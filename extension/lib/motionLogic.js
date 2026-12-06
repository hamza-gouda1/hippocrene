// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Pure motion maths for the liquid. Nothing here allocates once constructed,
// because all of it runs on every frame.

export const WAVE_COUNT = 4;
const WAVE_LIFE = 2.5;
const MAX_STEP = 0.1;

export const COVER_CLICK_SLOP = 8;
export const COVER_THROW_DISTANCE = 48;
export const COVER_THROW_MIN_FLICK_DISTANCE = 20;
export const COVER_THROW_VELOCITY = 450;

export const TEXT_SLIDE_DURATION_MS = 680;
export const TEXT_SLIDE_DELAY_BASE_MS = 60;
export const TEXT_SLIDE_STAGGER_MS = 70;

export const PLAY_POLYGONS = [
    [[8, 5], [13.6, 8.6], [13.6, 15.4], [8, 19]],
    [[13.4, 8.5], [19, 12], [19, 12], [13.4, 15.5]],
];
export const PAUSE_POLYGONS = [
    [[7, 5.5], [10.6, 5.5], [10.6, 18.5], [7, 18.5]],
    [[13.4, 5.5], [17, 5.5], [17, 18.5], [13.4, 18.5]],
];

export function clamp(x, lo, hi) {
    return Math.min(hi, Math.max(lo, x));
}

/** Whether the liquid needs 60 fps display-refresh pacing rather than closed 30 fps. */
export function needsFastPacing({
    isOpen = false,
    pouring = false,
    bodySettled = true,
    wavesActive = false,
    notchActive = false,
} = {}) {
    return Boolean(isOpen || pouring || !bodySettled || wavesActive || notchActive);
}

/** Whether reopening should skip the initial droplet phase and carry momentum forward. */
export function shouldSkipDrop(bodyWidth, bodyHeight, dropSize) {
    if (!Number.isFinite(bodyWidth) || !Number.isFinite(bodyHeight) ||
        !Number.isFinite(dropSize) || !(dropSize > 0))
        return false;
    return bodyWidth > dropSize || bodyHeight > dropSize;
}

/** Clamps a panel anchor rect inside panel margins when relayout reads unconstrained height. */
export function normalizeNotchRect(rect, {
    panelY = 0,
    panelHeight = 0,
    marginTop = 0,
    marginBottom = 0,
    fullHeightInset = 0,
} = {}) {
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y) ||
        !Number.isFinite(rect.width) || !Number.isFinite(rect.height) ||
        !(rect.width > 0) || !(rect.height > 0))
        return null;
    const py = Number.isFinite(panelY) ? panelY : 0;
    const ph = Number.isFinite(panelHeight) ? panelHeight : 0;
    const mt = Number.isFinite(marginTop) ? Math.max(0, marginTop) : 0;
    const mb = Number.isFinite(marginBottom) ? Math.max(0, marginBottom) : 0;
    const inset = Number.isFinite(fullHeightInset) ? Math.max(0, fullHeightInset) : 0;
    let {y, height} = rect;
    if (ph > 0) {
        const innerHeight = ph - mt - mb;
        if ((mt > 0 || mb > 0) && innerHeight > 1) {
            if (height > innerHeight + 0.5 || y < py + mt - 0.5) {
                y = py + mt;
                height = innerHeight;
            }
        } else if (height >= ph - 1 && ph > 2 * inset + 1) {
            y += inset;
            height -= 2 * inset;
        }
    }
    return {x: rect.x, y, width: rect.width, height};
}

const EXPO_NORM = 1 - Math.pow(2, -10);

/** Normalized exponential ease-out: `easeOutExpo(0) === 0` and `easeOutExpo(1) === 1`. */
export function easeOutExpo(t) {
    if (!Number.isFinite(t) || t <= 0)
        return 0;
    if (t >= 1)
        return 1;
    return (1 - Math.pow(2, -10 * t)) / EXPO_NORM;
}

/** Staggered track-change slide, skew, opacity and blur curve for card info items. */
export function trackTextSlide(elapsedMs, index = 0, direction = 1, calm = false, scale = 1) {
    const idx = Number.isFinite(index) ? Math.max(0, index) : 0;
    const delay = TEXT_SLIDE_DELAY_BASE_MS + TEXT_SLIDE_STAGGER_MS * idx;
    const localT = Number.isFinite(elapsedMs)
        ? clamp((elapsedMs - delay) / TEXT_SLIDE_DURATION_MS, 0, 1)
        : 1;
    const e = easeOutExpo(localT);
    const rem = 1 - e;
    const dir = direction < 0 ? -1 : 1;
    const factor = calm ? 0.45 : 1;
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
    return {
        opacity: Math.round(255 * e),
        tx: dir * 34 * s * factor * rem,
        skewDeg: dir * -10 * factor * rem,
        blurRadius: 10 * s * factor * rem,
        done: localT >= 1,
    };
}

function _finiteOrZero(v) {
    return Number.isFinite(v) ? v : 0;
}

/**
 * Guides an opening cover-flight target so the cover emerges inside the
 * expanding liquid body instead of floating in empty air during the drop.
 * Writes into `out` when returning an intermediate target (zero allocation).
 */
export function guideFlightTarget(rawTarget, thumb, body, out = null) {
    if (!rawTarget || !body || !thumb)
        return rawTarget;
    const pad = Math.max(2, thumb.width * 0.18);
    const bx1 = body.x;
    const by1 = body.y;
    const bx2 = body.x + body.width;
    const by2 = body.y + body.height;
    const tx1 = rawTarget.x;
    const ty1 = rawTarget.y;
    const tx2 = rawTarget.x + rawTarget.width;
    const ty2 = rawTarget.y + rawTarget.height;
    if (bx1 <= tx1 - pad && bx2 >= tx2 + pad && by2 >= ty2 + pad)
        return rawTarget;
    const thumbOverlapsX = bx1 <= thumb.x + thumb.width && bx2 >= thumb.x;
    const minPocket = Math.max(
        thumb.height * 3.0,
        Math.min(rawTarget.height * 0.45, thumb.height * 3.5)
    );
    if (!thumbOverlapsX || body.width < thumb.width + 2 * pad || body.height < minPocket)
        return thumb;
    const availW = clamp(body.width - 2 * pad, thumb.width, rawTarget.width);
    const availH = clamp(body.height - 2 * pad, thumb.height, rawTarget.height);
    const aspect = rawTarget.height > 0 ? rawTarget.width / rawTarget.height : 1;
    let width = availW;
    let height = width / aspect;
    if (height > availH) {
        height = availH;
        width = height * aspect;
    }
    const maxX = Math.max(bx1 + pad, bx2 - pad - width);
    const x = clamp(tx1, bx1 + pad, maxX);
    const topMin = Math.min(thumb.y, by1 + pad);
    const maxY = Math.max(topMin, by2 - pad - height);
    const y = clamp(ty1, topMin, maxY);
    const spanW = rawTarget.width - thumb.width;
    const frac = Math.abs(spanW) > 1e-3 ? clamp((width - thumb.width) / spanW, 0, 1) : 1;
    const r0 = Number.isFinite(thumb.radius) ? thumb.radius : 0;
    const r1 = Number.isFinite(rawTarget.radius) ? rawTarget.radius : 0;
    const dst = out ?? {x: 0, y: 0, width: 1, height: 1, radius: 0};
    dst.x = x;
    dst.y = y;
    dst.width = width;
    dst.height = height;
    dst.radius = r0 + (r1 - r0) * frac;
    return dst;
}

/** Pointer-driven 3D cover tilt around centre (`nx`, `ny` in -0.5..0.5). */
export function coverTilt(nx, ny, calm = false) {
    if (!Number.isFinite(nx) || !Number.isFinite(ny))
        return {rotX: 0, rotY: 0, scale: 1};
    const cx = clamp(nx, -0.5, 0.5);
    const cy = clamp(ny, -0.5, 0.5);
    const factor = calm ? 0.35 : 1;
    return {
        rotX: cy * -22 * factor,
        rotY: cx * 22 * factor,
        scale: 1 + 0.04 * factor,
    };
}

/**
 * Evaluates a sideways throw on the cover: returns 1 for next (throw left),
 * -1 for previous (throw right), or 0 when cancelled/below threshold/disallowed.
 */
export function evaluateThrow({
    dx, velocity = 0, scale = 1, canNext = false, canPrevious = false,
} = {}) {
    if (!Number.isFinite(dx) || !Number.isFinite(velocity))
        return 0;
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
    const dist = Math.abs(dx);
    const vel = Math.abs(velocity);
    const aligned = velocity === 0 || (dx < 0 ? velocity < 0 : velocity > 0);
    const triggered = dist >= COVER_THROW_DISTANCE * s ||
        (aligned && dist >= COVER_THROW_MIN_FLICK_DISTANCE * s &&
            vel >= COVER_THROW_VELOCITY * s);
    if (!triggered)
        return 0;
    const dir = dx < 0 ? 1 : -1;
    if (dir > 0 && !canNext)
        return 0;
    if (dir < 0 && !canPrevious)
        return 0;
    return dir;
}

/** Interpolates the 2 quad polygons between play (0) and pause (1). */
export function lerpPlayPolygons(morph) {
    const t = Number.isFinite(morph) ? clamp(morph, 0, 1) : 0;
    const out = [];
    for (let i = 0; i < 2; i++) {
        const a = PLAY_POLYGONS[i];
        const b = PAUSE_POLYGONS[i];
        const poly = [];
        for (let j = 0; j < 4; j++)
            poly.push([a[j][0] + (b[j][0] - a[j][0]) * t, a[j][1] + (b[j][1] - a[j][1]) * t]);
        out.push(poly);
    }
    return out;
}

/**
 * Returns the opening pour stream factor (0..1) and whether it has snapped
 * cleanly. Dropping spawns a narrow stream from the centre of the notch that
 * thins down and snaps cleanly around 0.30-0.44 s with zero lingering film.
 */
export function pourStream(since, {
    dropSeconds = 0.14,
    snapSeconds = 0.44,
    opening = true,
    calm = false,
} = {}) {
    if (!opening || !Number.isFinite(since) || since < 0)
        return {stream: 0, snapped: false};
    if (since >= snapSeconds)
        return {stream: 0, snapped: true};
    const scale = calm ? 0.72 : 1;
    if (since < dropSeconds) {
        const u = clamp(since / Math.max(dropSeconds, 1e-4), 0, 1);
        const raw = 0.45 + 0.55 * (1 - Math.pow(1 - u, 3));
        return {stream: raw * scale, snapped: false};
    }
    const span = Math.max(snapSeconds - dropSeconds, 1e-4);
    const u = clamp((since - dropSeconds) / span, 0, 1);
    return {stream: Math.pow(1 - u, 1.45) * scale, snapped: false};
}

/**
 * Smooth-minimum merge weight (0..1) applied only while retracting near the notch,
 * avoiding a hard seam on close without reintroducing an opening gap film.
 */
export function closeMergeFactor(notchBottom, bodyTop, bodyHeight, seedSize, closing) {
    if (!closing || !Number.isFinite(notchBottom) || !Number.isFinite(bodyTop) ||
        !Number.isFinite(bodyHeight) || !Number.isFinite(seedSize) ||
        bodyHeight <= seedSize)
        return 0;
    const gap = bodyTop - notchBottom;
    const prox = clamp(1 - gap / 28, 0, 1);
    const smoothProx = prox * prox * (3 - 2 * prox);
    const size = clamp((bodyHeight - seedSize) / 24, 0, 1);
    return smoothProx * size;
}

/**
 * Folds an ever-growing clock into 0..limit by running back and forth. 32-bit
 * shader floats stay precise, and the flow never jumps as it would on a reset.
 */
export function foldTime(clock, limit) {
    if (!Number.isFinite(clock) || !Number.isFinite(limit) || !(limit > 0))
        return 0;
    const period = 2 * limit;
    const phase = ((clock % period) + period) % period;
    return phase <= limit ? phase : period - phase;
}

/** Frame-rate independent easing: the share of a gap to close in `dt` seconds. */
export function approach(rate, dt) {
    if (!Number.isFinite(rate) || !Number.isFinite(dt) || !(rate > 0) || !(dt > 0))
        return 0;
    return 1 - Math.exp(-rate * dt);
}

/**
 * A rectangle [x, y, width, height] on four damped springs.
 *
 * Each step uses the exact solution for a spring with a fixed target. One long
 * step therefore lands where many short ones would, so motion is the same at
 * every refresh rate and a dropped frame cannot make it unstable.
 */
export class SpringRect {
    constructor() {
        this.pos = new Float64Array(4);
        this.vel = new Float64Array(4);
        this.target = new Float64Array(4);
    }

    aim(x, y, width, height) {
        this.target[0] = x;
        this.target[1] = y;
        this.target[2] = width;
        this.target[3] = height;
    }

    snap() {
        this.pos.set(this.target);
        this.vel.fill(0);
    }

    /**
     * @param {number} dt seconds
     * @param {ArrayLike<number>} stiffness one value per component
     * @param {number|ArrayLike<number>} damping ratio (or per-component array), below 1
     */
    step(dt, stiffness, damping) {
        if (!(dt > 0))
            return;
        for (let i = 0; i < 4; i++) {
            const rawDamping = Array.isArray(damping) ? damping[i] : damping;
            const zeta = clamp(rawDamping, 0.05, 0.995);
            const omega = Math.sqrt(stiffness[i]);
            const decay = zeta * omega;
            const ringing = omega * Math.sqrt(1 - zeta * zeta);
            const offset = this.pos[i] - this.target[i];
            const b = (this.vel[i] + decay * offset) / ringing;
            const fade = Math.exp(-decay * dt);
            const c = Math.cos(ringing * dt);
            const s = Math.sin(ringing * dt);
            this.pos[i] = this.target[i] + fade * (offset * c + b * s);
            this.vel[i] = fade * ((b * ringing - decay * offset) * c -
                (offset * ringing + decay * b) * s);
        }
    }

    get speed() {
        return Math.abs(this.vel[0]) + Math.abs(this.vel[1]) +
            Math.abs(this.vel[2]) + Math.abs(this.vel[3]);
    }

    get settled() {
        for (let i = 0; i < 4; i++) {
            if (Math.abs(this.pos[i] - this.target[i]) > 0.1 || Math.abs(this.vel[i]) > 1)
                return false;
        }
        return true;
    }
}

/** Exact analytical 1D damped harmonic spring. */
export class SpringValue {
    constructor(initial = 0) {
        this.pos = Number.isFinite(initial) ? initial : 0;
        this.vel = 0;
        this.target = this.pos;
    }

    aim(target) {
        if (Number.isFinite(target))
            this.target = target;
    }

    snap(value = this.target) {
        this.pos = Number.isFinite(value) ? value : 0;
        this.target = this.pos;
        this.vel = 0;
    }

    step(dt, stiffness = 280, damping = 0.85) {
        if (!Number.isFinite(dt) || !(dt > 0))
            return;
        const k = Math.max(1, Number(stiffness) || 280);
        const zeta = clamp(damping, 0.05, 0.995);
        const omega = Math.sqrt(k);
        const decay = zeta * omega;
        const ringing = omega * Math.sqrt(1 - zeta * zeta);
        const offset = this.pos - this.target;
        const b = (this.vel + decay * offset) / ringing;
        const fade = Math.exp(-decay * dt);
        const c = Math.cos(ringing * dt);
        const s = Math.sin(ringing * dt);
        this.pos = this.target + fade * (offset * c + b * s);
        this.vel = fade * ((b * ringing - decay * offset) * c -
            (offset * ringing + decay * b) * s);
    }
}

/**
 * Velocity-carrying 5-axis spring [x, y, width, height, radius] for the cover flight.
 * Retargets smoothly without velocity resets across mid-flight reversals or layout shifts.
 */
export class FlightSpring {
    constructor() {
        this._rect = new SpringRect();
        this._radius = new SpringValue();
        this.current = {x: 0, y: 0, width: 1, height: 1, radius: 0};
    }

    start(rect) {
        if (!rect)
            return;
        const x = _finiteOrZero(rect.x);
        const y = _finiteOrZero(rect.y);
        const w = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 1;
        const h = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 1;
        const r = Number.isFinite(rect.radius) && rect.radius >= 0 ? rect.radius : 0;
        this._rect.aim(x, y, w, h);
        this._rect.snap();
        this._radius.snap(r);
        this._syncCurrent();
    }

    step(dt, target, {
        stiffness = [250, 270, 220, 220],
        damping = 0.88,
        radiusStiffness = 240,
        radiusDamping = 0.88,
    } = {}) {
        if (!target)
            return this.current;
        const tx = _finiteOrZero(target.x);
        const ty = _finiteOrZero(target.y);
        const tw = Number.isFinite(target.width) && target.width > 0 ? target.width : 1;
        const th = Number.isFinite(target.height) && target.height > 0 ? target.height : 1;
        const tr = Number.isFinite(target.radius) && target.radius >= 0 ? target.radius : 0;
        this._rect.aim(tx, ty, tw, th);
        this._radius.aim(tr);
        if (Number.isFinite(dt) && dt > 0) {
            this._rect.step(dt, stiffness, damping);
            this._radius.step(dt, radiusStiffness, radiusDamping);
        }
        this._syncCurrent();
        return this.current;
    }

    isSettled(posTol = 0.5, velTol = 8) {
        for (let i = 0; i < 4; i++) {
            if (Math.abs(this._rect.pos[i] - this._rect.target[i]) > posTol ||
                Math.abs(this._rect.vel[i]) > velTol)
                return false;
        }
        if (Math.abs(this._radius.pos - this._radius.target) > posTol ||
            Math.abs(this._radius.vel) > velTol)
            return false;
        return true;
    }

    snapTo(target) {
        this.start(target);
        return this.current;
    }

    _syncCurrent() {
        this.current.x = this._rect.pos[0];
        this.current.y = this._rect.pos[1];
        this.current.width = Math.max(1, this._rect.pos[2]);
        this.current.height = Math.max(1, this._rect.pos[3]);
        this.current.radius = Math.max(0, this._radius.pos);
    }
}

/** Shockwaves packed as [x, y, age, power] for a vec4 uniform array. */
export class Waves {
    constructor() {
        this.data = new Float32Array(WAVE_COUNT * 4);
        this._next = 0;
        this.clear();
    }

    add(x, y, power) {
        if (!Number.isFinite(x) || !Number.isFinite(y) ||
            !Number.isFinite(power) || !(power > 0))
            return;
        const at = this._next * 4;
        this._next = (this._next + 1) % WAVE_COUNT;
        this.data[at] = x;
        this.data[at + 1] = y;
        this.data[at + 2] = 0;
        this.data[at + 3] = clamp(power, 0, 1);
    }

    step(dt) {
        if (!Number.isFinite(dt) || !(dt > 0))
            return;
        for (let at = 0; at < this.data.length; at += 4) {
            if (this.data[at + 3] === 0)
                continue;
            this.data[at + 2] += dt;
            if (this.data[at + 2] >= WAVE_LIFE)
                this.data[at + 3] = 0;
        }
    }

    get active() {
        for (let at = 3; at < this.data.length; at += 4) {
            if (this.data[at] > 0)
                return true;
        }
        return false;
    }

    clear() {
        this.data.fill(0);
    }
}

/**
 * Limits work to `fps` on any display. The schedule advances by whole
 * intervals, so rounding does not slowly lower the average rate.
 */
export class FramePacer {
    constructor(fps) {
        this.setRate(fps);
        this.reset();
    }

    setRate(fps) {
        const rate = Number.isFinite(fps) && fps > 0 ? fps : 60;
        this._interval = 1e6 / rate;
    }

    reset() {
        this._last = null;
        this._due = null;
    }

    /** Seconds since the last accepted frame, or 0 when this one is too early. */
    tick(nowUs) {
        if (!Number.isFinite(nowUs))
            return 0;
        if (this._last === null) {
            this._last = nowUs;
            this._due = nowUs + this._interval;
            return 1 / 60;
        }
        // Vblank times jitter slightly. Without some slack, a 60 Hz display
        // would randomly drop to 30 fps.
        if (nowUs < this._due - this._interval * 0.1)
            return 0;
        const dt = (nowUs - this._last) / 1e6;
        this._last = nowUs;
        this._due += this._interval;
        if (this._due < nowUs)
            this._due = nowUs + this._interval;
        return clamp(dt, 0, MAX_STEP);
    }
}

/**
 * Turns raw levels into movement. Mastered music sits in a narrow band near the
 * top of the meter, so each band is stretched between its own recent quiet and
 * loud levels. Rises are quick and falls are slow, as on a hardware meter.
 */
export class Envelope {
    constructor() {
        this.values = new Float32Array(3);
        this._low = new Float32Array(3);
        this._high = new Float32Array(3);
        this.reset();
    }

    reset() {
        this.values.fill(0);
        this._low.fill(1);
        this._high.fill(0);
    }

    step(levels, dt) {
        if (!Number.isFinite(dt) || !(dt > 0))
            return this.values;
        for (let i = 0; i < 3; i++) {
            const raw = levels?.[i];
            const level = clamp(Number.isFinite(raw) ? raw : 0, 0, 1);
            this._low[i] += (level - this._low[i]) *
                approach(level < this._low[i] ? 8 : 0.35, dt);
            this._high[i] += (level - this._high[i]) *
                approach(level > this._high[i] ? 12 : 0.35, dt);
            const range = Math.max(0.12, this._high[i] - this._low[i]);
            const audible = clamp(level / 0.1, 0, 1);
            const goal = clamp((level - this._low[i]) / range, 0, 1) * audible;
            this.values[i] += (goal - this.values[i]) *
                approach(goal > this.values[i] ? 38 : 7, dt);
            if (goal === 0 && this.values[i] < 1e-3)
                this.values[i] = 0;
        }
        return this.values;
    }
}
