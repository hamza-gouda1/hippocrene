// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {
    FramePacer, pourStream, SpringRect, WAVE_COUNT, Waves, approach, clamp,
    closeMergeFactor, foldTime, needsFastPacing, shouldSkipDrop,
} from './motionLogic.js';
import {DECLARATIONS, FRAGMENT, LIGHT_DECLARATIONS, LIGHT_FRAGMENT} from './shaders.js';
import {DEFAULT_PALETTE} from './palette.js';

const OPEN_FPS = 60;
const CLOSED_FPS = 30;
const CLOSED_INTERVAL_MS = 33;
const STIFFNESS = [360, 460, 360, 300];
const STIFFNESS_CLOSE = STIFFNESS.map(k => k * 1.45);
const FIRM = STIFFNESS.map(k => k * 2.5);
// Top y avoids overshooting into the notch while x, width and bottom height stay springy.
const DAMPING_OPEN = [0.73, 0.99, 0.73, 0.72];
const DAMPING_CLOSE = 0.85;
const DAMPING_FIRM = 0.92;
const DROP_SECONDS = 0.14;
const SNAP_SECONDS = 0.44;
const POUR_SECONDS = 0.75;
const DROP_SIZE = 68;
const DROP_GAP = 22;
const SEED_SIZE = 20;
const NOTCH_ACTIVE_SECONDS = 0.12;
const TIME_LIMIT = 900;
// Room around the liquid for its glow, shadow and spring overshoot.
const MARGIN_CLOSED = 56;
const MARGIN_OPEN = 72;

const WAVE_UNIFORM_NAMES = Array.from({length: WAVE_COUNT}, (_, i) =>
    [`u_w${i}x`, `u_w${i}y`, `u_w${i}z`, `u_w${i}w`]).flat();

const UNIFORM_NAMES = [
    'u_size_x', 'u_size_y', 'u_reach', 'u_time', 'u_motion', 'u_stream', 'u_merge', 'u_gain', 'u_opacity',
    'u_energy_x', 'u_energy_y', 'u_energy_z',
    'u_primary_r', 'u_primary_g', 'u_primary_b',
    'u_deep_r', 'u_deep_g', 'u_deep_b',
    'u_accent_r', 'u_accent_g', 'u_accent_b',
    'u_notch_x', 'u_notch_y', 'u_notch_w', 'u_notch_h',
    'u_body_x', 'u_body_y', 'u_body_w', 'u_body_h',
    ...WAVE_UNIFORM_NAMES,
];

const UNIFORM_INDEX = Object.create(null);
for (let i = 0; i < UNIFORM_NAMES.length; i++)
    UNIFORM_INDEX[UNIFORM_NAMES[i]] = i;

let _dummyTex = null;
let _darkBasePipeline = null;
let _darkUniformLocs = null;
let _lightBasePipeline = null;
let _lightUniformLocs = null;

function ensurePipeline(light = false) {
    if (light ? _lightBasePipeline : _darkBasePipeline)
        return;
    const ctx = Clutter.get_default_backend().get_cogl_context();
    if (!_dummyTex) {
        _dummyTex = Cogl.Texture2D.new_from_data(ctx, 1, 1,
            Cogl.PixelFormat.RGBA_8888_PRE, 4, new Uint8Array([255, 255, 255, 255]));
    }
    const base = Cogl.Pipeline.new(ctx);
    base.set_layer_texture(0, _dummyTex);
    base.set_blend('RGBA = ADD(SRC_COLOR, DST_COLOR*(1-SRC_COLOR[A]))');
    const fs = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
        light ? LIGHT_DECLARATIONS : DECLARATIONS, null);
    fs.set_replace(light ? LIGHT_FRAGMENT : FRAGMENT);
    base.add_snippet(fs);

    const locs = new Int32Array(UNIFORM_NAMES.length);
    for (let i = 0; i < UNIFORM_NAMES.length; i++)
        locs[i] = base.get_uniform_location(UNIFORM_NAMES[i]);
    if (light) {
        _lightBasePipeline = base;
        _lightUniformLocs = locs;
    } else {
        _darkBasePipeline = base;
        _darkUniformLocs = locs;
    }
}

const LiquidEffect = GObject.registerClass(
class HippocreneLiquidEffect extends Clutter.Effect {
    _init(light = false) {
        super._init();
        this._light = Boolean(light);
        this._pipeline = null;
        this._locs = null;
        this._values = new Float32Array(UNIFORM_NAMES.length);
        this._pushed = new Float32Array(UNIFORM_NAMES.length).fill(NaN);
        this._paintBox = new Clutter.ActorBox();
        this._originX = 0;
        this._originY = 0;
        this._bodyX = 0;
        this._bodyY = 0;
        this._trackBody = false;
        this._waveData = null;
    }

    _ensurePipeline() {
        if (this._pipeline)
            return;
        ensurePipeline(this._light);
        this._pipeline = (this._light ? _lightBasePipeline : _darkBasePipeline).copy();
        this._locs = this._light ? _lightUniformLocs : _darkUniformLocs;
        this._pushed.fill(NaN);
        for (let i = 0; i < UNIFORM_NAMES.length; i++) {
            const loc = this._locs[i];
            if (loc >= 0) {
                const v = this._values[i];
                this._pipeline.set_uniform_1f(loc, v);
                this._pushed[i] = v;
            }
        }
    }

    setLight(light) {
        const next = Boolean(light);
        if (next === this._light)
            return false;
        this._light = next;
        if (!this._pipeline)
            return true;
        this._pipeline = null;
        this._locs = null;
        this._ensurePipeline();
        return true;
    }

    setScalar(name, value) {
        const idx = UNIFORM_INDEX[name];
        if (idx === undefined || !this._values)
            return;
        this._values[idx] = value;
        const f32 = this._values[idx];
        if (!this._pipeline || !this._locs || this._pushed[idx] === f32)
            return;
        const loc = this._locs[idx];
        if (loc >= 0) {
            this._pipeline.set_uniform_1f(loc, f32);
            this._pushed[idx] = f32;
        }
    }

    setStageFrame(originX, originY, bodyX, bodyY, trackBody, waveData) {
        this._originX = originX;
        this._originY = originY;
        this._bodyX = bodyX;
        this._bodyY = bodyY;
        this._trackBody = trackBody;
        this._waveData = waveData;
    }

    release() {
        this._pipeline = null;
        this._locs = null;
        this._values = null;
        this._pushed = null;
        this._waveData = null;
        this._paintBox = null;
    }

    vfunc_paint_node(node, _paintContext) {
        const actor = this.get_actor();
        if (!actor || !this._values)
            return;
        const alloc = actor.get_allocation_box();
        const width = alloc.get_width();
        const height = alloc.get_height();
        if (width <= 0 || height <= 0)
            return;
        const opacity = actor.get_paint_opacity() / 255;
        if (opacity <= 0)
            return;
        this._ensurePipeline();
        this.setScalar('u_opacity', opacity);
        if (this._trackBody) {
            const [ax, ay] = actor.get_transformed_position();
            if (Number.isFinite(ax) && Number.isFinite(ay) &&
                Math.abs(this._originX - ax) < MARGIN_OPEN &&
                Math.abs(this._originY - ay) < MARGIN_OPEN &&
                (Math.abs(ax - this._originX) > 1e-3 || Math.abs(ay - this._originY) > 1e-3)) {
                this.setScalar('u_body_x', this._bodyX - ax);
                this.setScalar('u_body_y', this._bodyY - ay);
                const waves = this._waveData;
                if (waves) {
                    for (let i = 0; i < WAVE_COUNT; i++) {
                        const at = i * 4;
                        if (waves[at + 3] > 0) {
                            this.setScalar(WAVE_UNIFORM_NAMES[at], waves[at] - ax);
                            this.setScalar(WAVE_UNIFORM_NAMES[at + 1], waves[at + 1] - ay);
                        }
                    }
                }
            }
        }
        const pipelineNode = new Clutter.PipelineNode(this._pipeline);
        node.add_child(pipelineNode);
        const box = this._paintBox;
        box.set_origin(0, 0);
        box.set_size(width, height);
        pipelineNode.add_texture_rectangle(box, 0, 0, 1, 1);
    }
});

/**
 * Draws and animates the liquid.
 *
 * All rectangles are `{x, y, width, height}` in stage coordinates (or `parent`
 * coordinates when `setOrigin()` is not used).
 * The buffer covers only the notch while closed. It grows once when the card
 * opens and shrinks again after the last drop is back in the notch.
 */
export class Liquid {
    /**
     * @param {object} options
     * @param {Clutter.Actor} options.parent needs a fixed layout
     * @param {(dt: number) => ArrayLike<number>|null} options.energy smoothed
     *   levels from 0 to 1, called once per drawn frame
     */
    constructor({parent, energy, light = false}) {
        this._energy = energy;
        this._notch = {x: 0, y: 0, width: 1, height: 1};
        this._card = null;
        this._origin = {x: 0, y: 0};
        this._holderOrigin = {x: 0, y: 0};
        this._hasStageOrigin = false;
        this._body = new SpringRect();
        this._waves = new Waves();
        this._pacer = new FramePacer(CLOSED_FPS);
        this._palette = DEFAULT_PALETTE.map(colour => [...colour]);
        this._paletteGoal = DEFAULT_PALETTE;
        this._time = 4;
        this._since = POUR_SECONDS;
        this._notchActive = 0;
        this._motion = 0;
        this._stream = 0;
        this._merge = 0;
        this._snapRippled = true;
        this._skipDrop = false;
        this._closeTargetW = SEED_SIZE;
        this._tucked = false;
        this._gain = 0;
        this._light = Boolean(light);
        this._playing = false;
        this._calm = false;
        this._paceState = {isOpen: false, pouring: false, bodySettled: true, wavesActive: false, notchActive: false};
        this._pieces = {size: [1, 1], notch: [0, 0, 1, 1], body: [0, 0, 1, 1], energy: [0, 0, 0]};
        this._wavePixels = new Array(this._waves.data.length).fill(0);

        // Drawn directly onto the stage via Clutter.Effect + PipelineNode (no FBO).
        this.actor = new St.Widget({
            reactive: false,
            can_focus: false,
        });
        this._effect = new LiquidEffect(this._light);
        this.actor.add_effect(this._effect);
        parent.add_child(this.actor);

        this._timeline = new Clutter.Timeline({
            actor: this.actor,
            duration: 1000,
            repeat_count: -1,
        });
        this._frameId = this._timeline.connect('new-frame', () => this._onFrame());
        this._timerId = 0;
        this._mappedId = this.actor.connect('notify::mapped', () => this._wake());
        this._destroyId = this.actor.connect('destroy', () => {
            this._rest();
            if (this._timeline) {
                this._timeline.disconnect(this._frameId);
                this._timeline.actor = null;
                this._timeline = null;
            }
            this._effect?.release();
            this._effect = null;
            this.actor = null;
        });
        St.Settings.get().connectObject('notify::enable-animations',
            () => this._wake(), this);
        this._resetBody();
        this._resize();
        this._draw();
    }

    get isOpen() {
        return this._card !== null;
    }

    /** Writes the animated liquid body rect (stage coords) into `out` while open or unsettled. */
    activeBodyRect(out) {
        if (!this.actor || !this._body || (!this._card && this._body.settled))
            return null;
        const dst = out ?? {x: 0, y: 0, width: 1, height: 1};
        dst.x = this._body.pos[0];
        dst.y = this._body.pos[1];
        dst.width = this._body.pos[2];
        dst.height = this._body.pos[3];
        return dst;
    }

    /** Sets `parent`'s stage position so liquid geometry stays in stage coordinates. */
    setOrigin(x, y) {
        if (!this.actor || !Number.isFinite(x) || !Number.isFinite(y))
            return;
        if (this._hasStageOrigin &&
            Math.abs(this._holderOrigin.x - x) < 1e-3 &&
            Math.abs(this._holderOrigin.y - y) < 1e-3)
            return;
        this._hasStageOrigin = true;
        this._holderOrigin.x = x;
        this._holderOrigin.y = y;
        this._applyActorPlacement();
        this._draw();
    }

    /** Follows the notch as its title, clock or neighbours change width. */
    setNotch(rect) {
        if (!this.actor)
            return;
        const n = this._notch;
        if (Math.abs(rect.x - n.x) < 1e-3 && Math.abs(rect.y - n.y) < 1e-3 &&
            Math.abs(rect.width - n.width) < 1e-3 && Math.abs(rect.height - n.height) < 1e-3)
            return;
        this._notch = {...rect};
        if (!this.isOpen && this._since >= POUR_SECONDS && this._body.settled)
            this._resetBody();
        if (this._animated && n.width > 1)
            this._notchActive = NOTCH_ACTIVE_SECONDS;
        this._resize();
        this._draw();
        this._wake();
    }

    /** Opens onto `rect`, or follows it when the card is already open. */
    open(rect) {
        if (!this.actor)
            return;
        const opening = !this.isOpen;
        if (!opening && this._card &&
            Math.abs(rect.x - this._card.x) < 1e-3 &&
            Math.abs(rect.y - this._card.y) < 1e-3 &&
            Math.abs(rect.width - this._card.width) < 1e-3 &&
            Math.abs(rect.height - this._card.height) < 1e-3)
            return;
        this._card = {...rect};
        this._merge = 0;
        if (opening) {
            const skipDrop = shouldSkipDrop(this._body.pos[2], this._body.pos[3], DROP_SIZE);
            this._skipDrop = skipDrop;
            this._tucked = false;
            this._since = skipDrop ? SNAP_SECONDS : 0;
            this._stream = 0;
            this._snapRippled = skipDrop;
            this._pacer.setRate(OPEN_FPS);
            this._pacer.reset();
        }
        if (!this._animated) {
            this._jump();
        } else {
            this._resize();
            this._draw();
        }
        this._wake();
    }

    close() {
        if (!this.actor || !this.isOpen)
            return;
        this._card = null;
        this._since = 0;
        this._stream = 0;
        this._snapRippled = true;
        this._skipDrop = false;
        this._tucked = false;
        this._closeTargetW = clamp(this._body.pos[2], SEED_SIZE, Math.max(SEED_SIZE, this._notch.width - 4));
        if (!this._animated) {
            this._jump();
        } else {
            this._resize();
            this._draw();
        }
        this._wake();
    }

    ripple(x, y, power = 1) {
        if (!this.actor || !this._animated)
            return;
        this._waves.add(x, y, power * (this._calm ? 0.4 : 1));
        this._wake();
    }

    setPalette(palette) {
        if (!this.actor)
            return;
        this._paletteGoal = palette ?? DEFAULT_PALETTE;
        this._wake();
    }

    setPlaying(playing) {
        if (!this.actor)
            return;
        this._playing = playing;
        this._wake();
    }

    setCalm(calm) {
        if (!this.actor)
            return;
        this._calm = calm;
        this._wake();
    }

    setLight(light) {
        if (!this.actor)
            return;
        const next = Boolean(light);
        if (next === this._light)
            return;
        this._light = next;
        this._effect?.setLight(next);
        this._draw();
    }

    destroy() {
        if (!this.actor)
            return;
        St.Settings.get().disconnectObject(this);
        this._rest();
        if (this._timeline) {
            this._timeline.disconnect(this._frameId);
            this._timeline.actor = null;
            this._timeline = null;
        }
        if (this._mappedId) {
            this.actor.disconnect(this._mappedId);
            this._mappedId = 0;
        }
        if (this._destroyId) {
            this.actor.disconnect(this._destroyId);
            this._destroyId = 0;
        }
        this._energy = null;
        if (this._effect) {
            this.actor.remove_effect(this._effect);
            this._effect.release();
            this._effect = null;
        }
        this.actor.destroy();
        this.actor = null;
        this._notch = null;
        this._card = null;
        this._origin = null;
        this._holderOrigin = null;
        this._body = null;
        this._waves = null;
        this._paceState = null;
        this._notchActive = 0;
        this._skipDrop = false;
        this._closeTargetW = SEED_SIZE;
        this._tucked = false;
    }

    get _animated() {
        return St.Settings.get().enable_animations;
    }

    _resetBody() {
        this._tucked = false;
        this._aimAtNotch();
        this._body.snap();
    }

    _aimAtNotch() {
        const n = this._notch;
        const size = Math.min(SEED_SIZE, n.height - 4, n.width);
        this._body.aim(n.x + (n.width - size) / 2, n.y + (n.height - size) / 2,
            Math.max(1, size), Math.max(1, size));
    }

    _aim() {
        const n = this._notch;
        if (this._card && this._since < DROP_SECONDS) {
            const dropY = Math.max(n.y + n.height + DROP_GAP, this._card.y + 16);
            this._body.aim(n.x + (n.width - DROP_SIZE) / 2, dropY, DROP_SIZE, DROP_SIZE);
        } else if (this._card) {
            const c = this._card;
            this._body.aim(c.x, c.y, c.width, c.height);
        } else {
            if (!this._tucked && this._body.pos[1] + this._body.pos[3] <= n.y + n.height + 2)
                this._tucked = true;
            if (this._tucked) {
                this._aimAtNotch();
            } else {
                const w = clamp(this._closeTargetW, Math.min(SEED_SIZE, n.width), Math.max(1, n.width - 4));
                const h = Math.max(1, n.height - 4);
                this._body.aim(n.x + (n.width - w) / 2, n.y + (n.height - h) / 2, w, h);
            }
        }
    }

    _jump() {
        this._since = POUR_SECONDS;
        this._notchActive = 0;
        this._skipDrop = false;
        this._tucked = false;
        this._motion = 0;
        this._stream = 0;
        this._merge = 0;
        this._snapRippled = true;
        this._waves.clear();
        if (this._card) {
            this._aim();
            this._body.snap();
        } else {
            this._resetBody();
        }
        this._resize();
        this._draw();
    }

    /** The buffer is sized for where the liquid can go, not for each frame. */
    _resize() {
        const n = this._notch;
        const open = this._card !== null || this._since < POUR_SECONDS || !this._body.settled;
        const margin = open ? MARGIN_OPEN : MARGIN_CLOSED;
        if (this._card)
            this._reach = {...this._card};
        else if (!open)
            this._reach = null;
        const r = this._reach ?? n;
        const x1 = Math.floor(Math.min(n.x, r.x) - margin);
        const x2 = Math.ceil(Math.max(n.x + n.width, r.x + r.width) + margin);
        // Nothing can be drawn above the notch: that is the edge of the screen.
        const y1 = Math.floor(n.y - Math.min(margin, MARGIN_CLOSED));
        const y2 = Math.ceil(Math.max(n.y + n.height, r.y + r.height) + margin);
        this._origin = {x: x1, y: y1};
        this._pieces.size[0] = x2 - x1;
        this._pieces.size[1] = y2 - y1;
        // The glow must be gone before the buffer ends, or its edge shows as a box.
        this._pieces.reach = margin - 6;
        this._applyActorPlacement();
    }

    _applyActorPlacement() {
        if (!this.actor || !this._origin || !this._holderOrigin)
            return;
        this.actor.set_position(
            this._origin.x - this._holderOrigin.x,
            this._origin.y - this._holderOrigin.y
        );
        this.actor.set_size(this._pieces.size[0], this._pieces.size[1]);
    }

    /**
     * Picks what drives the animation. A timeline wakes on every refresh of the
     * display, which suits the open card. The closed notch needs far fewer
     * frames, so a timer drives it. A hidden notch needs neither.
     */
    _wake() {
        if (!this._timeline)
            return;
        if (!this.actor.mapped) {
            this._rest();
            return;
        }
        if (!this._animated) {
            this._rest();
            this._snapColours();
            this._draw();
            return;
        }
        if (this._isStill()) {
            this._rest();
            this._draw();
            return;
        }
        const ps = this._paceState;
        ps.isOpen = this._card !== null;
        ps.pouring = this._since < POUR_SECONDS;
        ps.bodySettled = this._body.settled;
        ps.wavesActive = this._waves.active;
        ps.notchActive = this._notchActive > 0;
        const fast = needsFastPacing(ps);
        this._pacer.setRate(fast ? OPEN_FPS : CLOSED_FPS);
        if (fast ? this._timeline.is_playing() : this._timerId)
            return;
        this._rest();
        this._pacer.reset();
        if (fast) {
            this._timeline.start();
        } else {
            const timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSED_INTERVAL_MS, () => {
                if (this._timerId !== timerId)
                    return GLib.SOURCE_REMOVE;
                this._onFrame(timerId);
                return this._timerId === timerId ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
            });
            this._timerId = timerId;
        }
    }

    _rest(firingTimerId = 0) {
        this._timeline?.stop();
        if (this._timerId && this._timerId !== firingTimerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
    }

    _onFrame(firingTimerId = 0) {
        if (!this.actor) {
            this._rest(firingTimerId);
            return;
        }
        if (!this._animated) {
            this._rest(firingTimerId);
            this._jump();
            return;
        }
        const dt = this._pacer.tick(GLib.get_monotonic_time());
        if (dt === 0)
            return;
        this._advance(dt);
        this._draw();
        if (this._isStill())
            this._rest(firingTimerId);
        else
            this._wake();
    }

    _advance(dt) {
        if (this._notchActive > 0)
            this._notchActive = Math.max(0, this._notchActive - dt);
        this._since += dt;
        this._aim();
        const pouring = this._since < POUR_SECONDS;
        const stiffness = this._card ? (pouring ? STIFFNESS : FIRM) : (this._tucked ? FIRM : STIFFNESS_CLOSE);
        const damping = this._card ? (pouring ? DAMPING_OPEN : DAMPING_FIRM) : (this._tucked ? DAMPING_FIRM : DAMPING_CLOSE);
        const prevY = this._body.pos[1];
        this._body.step(dt, stiffness, damping);
        if (this._card && this._since >= DROP_SECONDS &&
            (!this._skipDrop || prevY >= this._card.y - 0.05) &&
            this._body.pos[1] < this._card.y) {
            this._body.pos[1] = this._card.y;
            if (this._body.vel[1] < 0)
                this._body.vel[1] = 0;
        }
        if (this._body.pos[2] < 8) {
            this._body.pos[2] = 8;
            if (this._body.vel[2] < 0)
                this._body.vel[2] = 0;
        }
        if (this._body.pos[3] < 8) {
            this._body.pos[3] = 8;
            if (this._body.vel[3] < 0)
                this._body.vel[3] = 0;
        }
        this._merge = this._card || this._tucked ? 0 : closeMergeFactor(
            this._notch.y + this._notch.height,
            this._body.pos[1],
            this._body.pos[3],
            Math.max(1, this._notch.height - 4),
            !this._body.settled
        );

        const {stream, snapped} = pourStream(this._since, {
            dropSeconds: DROP_SECONDS,
            snapSeconds: SNAP_SECONDS,
            opening: this._card !== null,
            calm: this._calm,
        });
        this._stream = stream;
        if (this._card && !this._snapRippled && snapped) {
            this._snapRippled = true;
            this._waves.add(this._notch.x + this._notch.width * 0.5, this._card.y,
                this._calm ? 0.22 : 0.52);
        }

        const goal = pouring ? clamp(this._body.speed / 1200, 0, 1) : 0;
        this._motion += (goal - this._motion) * approach(goal > this._motion ? 22 : 12, dt);
        if (this._motion < 1e-3 && goal < 1e-3)
            this._motion = 0;

        const gain = this._playing ? 1 : 0;
        this._gain += (gain - this._gain) * approach(gain ? 6 : 3.6, dt);
        if (Math.abs(this._gain - gain) < 1e-3)
            this._gain = gain;

        this._easeColours(dt);
        this._waves.step(dt);

        const levels = this._energy?.(dt) ?? null;
        const scale = this._gain * (this._calm ? 0.35 : 1);
        for (let i = 0; i < 3; i++)
            this._pieces.energy[i] = (levels ? levels[i] : 0) * scale;

        const pace = this._gain * (this._calm ? 0.35 : 1);
        this._time += dt * (0.25 * Math.max(this._gain, this._motion) +
            0.75 * pace + 0.8 * this._pieces.energy[0]);

        if (!this._card && !pouring && this._body.settled && this._reach !== null) {
            this._pacer.setRate(CLOSED_FPS);
            this._merge = 0;
            this._resetBody();
            this._resize();
        }
    }

    _easeColours(dt) {
        const share = approach(5, dt);
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
                const gap = this._paletteGoal[i][j] - this._palette[i][j];
                this._palette[i][j] += Math.abs(gap) < 2e-3 ? gap : gap * share;
            }
        }
    }

    _snapColours() {
        this._gain = this._playing ? 1 : 0;
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++)
                this._palette[i][j] = this._paletteGoal[i][j];
        }
    }

    _isStill() {
        if (this._playing || this._gain > 0 || this._motion > 0 || this._stream > 0)
            return false;
        if (this._since < POUR_SECONDS || !this._body.settled ||
            this._waves.active || this._notchActive > 0)
            return false;
        return this._palette.every((colour, i) =>
            colour.every((v, j) => v === this._paletteGoal[i][j]));
    }

    _draw() {
        const {x, y} = this._origin;
        const {size, notch, body, energy} = this._pieces;
        const n = this._notch;
        notch[0] = n.x - x;
        notch[1] = n.y - y;
        notch[2] = n.width;
        notch[3] = n.height;
        body[0] = this._body.pos[0] - x;
        body[1] = this._body.pos[1] - y;
        body[2] = this._body.pos[2];
        body[3] = this._body.pos[3];
        const waves = this._waves.data;
        for (let at = 0; at < waves.length; at += 4) {
            this._wavePixels[at] = waves[at] - x;
            this._wavePixels[at + 1] = waves[at + 1] - y;
            this._wavePixels[at + 2] = waves[at + 2];
            this._wavePixels[at + 3] = waves[at + 3];
        }

        const fx = this._effect;
        if (!fx)
            return;
        fx.setStageFrame(
            x, y,
            this._body.pos[0], this._body.pos[1],
            this._hasStageOrigin && (this._since < POUR_SECONDS || !this._body.settled || this._notchActive > 0),
            this._waves.data
        );
        fx.setScalar('u_size_x', size[0]);
        fx.setScalar('u_reach', this._pieces.reach ?? MARGIN_CLOSED - 6);
        fx.setScalar('u_size_y', size[1]);
        fx.setScalar('u_time', foldTime(this._time, TIME_LIMIT));
        fx.setScalar('u_motion', this._motion);
        fx.setScalar('u_stream', this._stream);
        fx.setScalar('u_merge', this._merge);
        fx.setScalar('u_gain', this._gain);
        fx.setScalar('u_energy_x', energy[0]);
        fx.setScalar('u_energy_y', energy[1]);
        fx.setScalar('u_energy_z', energy[2]);
        fx.setScalar('u_primary_r', this._palette[0][0]);
        fx.setScalar('u_primary_g', this._palette[0][1]);
        fx.setScalar('u_primary_b', this._palette[0][2]);
        fx.setScalar('u_deep_r', this._palette[1][0]);
        fx.setScalar('u_deep_g', this._palette[1][1]);
        fx.setScalar('u_deep_b', this._palette[1][2]);
        fx.setScalar('u_accent_r', this._palette[2][0]);
        fx.setScalar('u_accent_g', this._palette[2][1]);
        fx.setScalar('u_accent_b', this._palette[2][2]);
        fx.setScalar('u_notch_x', notch[0]);
        fx.setScalar('u_notch_y', notch[1]);
        fx.setScalar('u_notch_w', notch[2]);
        fx.setScalar('u_notch_h', notch[3]);
        fx.setScalar('u_body_x', body[0]);
        fx.setScalar('u_body_y', body[1]);
        fx.setScalar('u_body_w', body[2]);
        fx.setScalar('u_body_h', body[3]);
        for (let i = 0; i < WAVE_COUNT; i++) {
            const at = i * 4;
            fx.setScalar(WAVE_UNIFORM_NAMES[at], this._wavePixels[at]);
            fx.setScalar(WAVE_UNIFORM_NAMES[at + 1], this._wavePixels[at + 1]);
            fx.setScalar(WAVE_UNIFORM_NAMES[at + 2], this._wavePixels[at + 2]);
            fx.setScalar(WAVE_UNIFORM_NAMES[at + 3], this._wavePixels[at + 3]);
        }
        if (this.actor?.mapped)
            fx.queue_repaint();
    }
}
