// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {FramePacer, approach, clamp, foldTime} from './motionLogic.js';
import {DEFAULT_PALETTE} from './palette.js';
import {RADIAL_DECLARATIONS, RADIAL_FRAGMENT} from './shaders.js';

const GENTLE_FPS = 30;
const LIVE_FPS = 60;
const CLOCK_LIMIT = 900;

const UNIFORM_NAMES = [
    'u_size_x', 'u_size_y', 'u_time',
    'u_energy_x', 'u_energy_y', 'u_energy_z',
    'u_live', 'u_gain', 'u_motion', 'u_light',
    'u_c0_r', 'u_c0_g', 'u_c0_b',
    'u_c2_r', 'u_c2_g', 'u_c2_b',
    'u_opacity',
];

let _basePipeline = null;
let _dummyTex = null;
let _uniformLocs = null;

function ensureRadialPipeline() {
    if (_basePipeline)
        return;
    const ctx = Clutter.get_default_backend().get_cogl_context();
    const tex = Cogl.Texture2D.new_from_data(ctx, 1, 1,
        Cogl.PixelFormat.RGBA_8888_PRE, 4, new Uint8Array([255, 255, 255, 255]));
    const base = Cogl.Pipeline.new(ctx);
    base.set_layer_texture(0, tex);
    base.set_blend('RGBA = ADD(SRC_COLOR, DST_COLOR*(1-SRC_COLOR[A]))');
    const fs = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, RADIAL_DECLARATIONS, null);
    fs.set_replace(RADIAL_FRAGMENT);
    base.add_snippet(fs);

    _uniformLocs = Object.create(null);
    for (const name of UNIFORM_NAMES)
        _uniformLocs[name] = base.get_uniform_location(name);
    _dummyTex = tex;
    _basePipeline = base;
}

const RadialEffect = GObject.registerClass(
class HippocreneRadialEffect extends Clutter.Effect {
    _init(state) {
        super._init();
        this._state = state;
        ensureRadialPipeline();
        this._pipeline = _basePipeline.copy();
    }

    _setScalar(name, value) {
        const loc = _uniformLocs[name];
        if (loc >= 0)
            this._pipeline.set_uniform_1f(loc, value);
    }

    release() {
        this._pipeline = null;
        this._state = null;
    }

    vfunc_paint_node(node, _paintContext) {
        const actor = this.get_actor();
        if (!actor || !this._pipeline || !this._state)
            return;
        const alloc = actor.get_allocation_box();
        const width = alloc.get_width();
        const height = alloc.get_height();
        if (width <= 0 || height <= 0)
            return;
        const opacity = actor.get_paint_opacity() / 255;
        if (opacity <= 0)
            return;

        const s = this._state;
        const c0 = s.c0;
        const c2 = s.c2;
        const e = s.energy;
        this._setScalar('u_size_x', width);
        this._setScalar('u_size_y', height);
        this._setScalar('u_time', s.time);
        this._setScalar('u_energy_x', e[0]);
        this._setScalar('u_energy_y', e[1]);
        this._setScalar('u_energy_z', e[2]);
        this._setScalar('u_live', s.live);
        this._setScalar('u_gain', s.gain);
        this._setScalar('u_motion', s.motion);
        this._setScalar('u_light', s.light);
        this._setScalar('u_c0_r', c0[0]);
        this._setScalar('u_c0_g', c0[1]);
        this._setScalar('u_c0_b', c0[2]);
        this._setScalar('u_c2_r', c2[0]);
        this._setScalar('u_c2_g', c2[1]);
        this._setScalar('u_c2_b', c2[2]);
        this._setScalar('u_opacity', opacity);

        const pipelineNode = new Clutter.PipelineNode(this._pipeline);
        node.add_child(pipelineNode);
        const box = new Clutter.ActorBox();
        box.set_origin(0, 0);
        box.set_size(width, height);
        pipelineNode.add_texture_rectangle(box, 0, 0, 1, 1);
    }
});

/** Round direct-stage radial visual shown around the app icon for sound-only apps. */
export class RadialVisual {
    constructor({size = 148} = {}) {
        this._active = false;
        this._shown = false;
        this._playing = false;
        this._calm = false;
        this._light = false;
        this._live = false;
        this._gain = 0;
        this._clock = 0;
        this._gone = false;
        this._pacer = new FramePacer(GENTLE_FPS);
        this._energy = new Float32Array(3);
        this._state = {
            time: 0,
            energy: this._energy,
            live: 0,
            gain: 0,
            motion: 1,
            light: 0,
            c0: [...DEFAULT_PALETTE[0]],
            c2: [...DEFAULT_PALETTE[2]],
        };

        this.actor = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: size,
            height: size,
            x_expand: false,
            y_expand: false,
            visible: false,
        });
        this._ringActor = new St.Widget({
            x_expand: true,
            y_expand: true,
        });
        this._effect = new RadialEffect(this._state);
        this._ringActor.add_effect(this._effect);
        this._icon = new St.Icon({
            style_class: 'hippocrene-radial-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.actor.add_child(this._ringActor);
        this.actor.add_child(this._icon);

        this._timeline = new Clutter.Timeline({
            actor: this.actor,
            duration: 1000,
            repeat_count: -1,
        });
        this._timeline.connectObject('new-frame', () => this._onFrame(), this);
        this.actor.connectObject(
            'notify::mapped', () => this._wake(),
            'destroy', () => this._release(), this);
        St.Settings.get().connectObject('notify::enable-animations', () => this._wake(), this);
    }

    setActive(active) {
        if (this._gone)
            return;
        active = active === true;
        if (active === this._active)
            return;
        this._active = active;
        this.actor.visible = active;
        if (!active)
            this._gain = 0;
        this._wake();
    }

    setShown(shown) {
        if (this._gone)
            return;
        shown = shown === true;
        if (shown === this._shown)
            return;
        this._shown = shown;
        this._wake();
    }

    setPlaying(playing) {
        if (this._gone)
            return;
        playing = playing === true;
        if (playing === this._playing)
            return;
        this._playing = playing;
        this._wake();
    }

    setCalm(calm) {
        if (this._gone)
            return;
        this._calm = calm === true;
        this._syncState();
    }

    setLight(light) {
        if (this._gone)
            return;
        const next = light === true;
        if (next === this._light)
            return;
        this._light = next;
        this._state.light = next ? 1 : 0;
        this._ringActor?.queue_redraw();
    }

    setIcon(gicon) {
        if (this._gone || !this._icon)
            return;
        this._icon.gicon = gicon;
    }

    setPalette(palette) {
        if (this._gone)
            return;
        const p = Array.isArray(palette) && palette.length >= 3 ? palette : DEFAULT_PALETTE;
        for (let i = 0; i < 3; i++) {
            this._state.c0[i] = p[0][i];
            this._state.c2[i] = p[2][i];
        }
        this._ringActor?.queue_redraw();
    }

    setSize(width, height) {
        if (this._gone || !this.actor)
            return;
        this.actor.set_size(width, height);
        this._ringActor?.queue_redraw();
    }

    setEnergy(live, values) {
        if (this._gone)
            return;
        const nextLive = live === true;
        if (nextLive !== this._live) {
            this._live = nextLive;
            this._pacer.setRate(nextLive ? LIVE_FPS : GENTLE_FPS);
        }
        for (let i = 0; i < 3; i++) {
            const v = values?.[i];
            this._energy[i] = nextLive && Number.isFinite(v) ? clamp(v, 0, 1) : 0;
        }
        this._syncState();
    }

    _syncState() {
        if (this._gone)
            return;
        const animated = St.Settings.get().enable_animations;
        this._state.time = foldTime(this._clock, CLOCK_LIMIT);
        this._state.live = animated && this._live ? 1 : 0;
        this._state.gain = this._gain;
        this._state.motion = !animated ? 0 : (this._calm ? 0.35 : 1);
        if (animated && this._active && this._shown && this.actor?.mapped)
            this._ringActor?.queue_redraw();
    }

    _stop() {
        if (this._timeline?.is_playing())
            this._timeline.stop();
    }

    _wake() {
        if (this._gone || !this.actor || !this._timeline)
            return;
        const animated = St.Settings.get().enable_animations;
        if (!animated)
            this._gain = this._playing ? 1 : 0;
        this._syncState();
        const need = this._active && this._shown && this.actor.mapped &&
            animated && (this._playing || this._gain > 0);
        if (need) {
            if (!this._timeline.is_playing()) {
                this._pacer.reset();
                this._timeline.start();
            }
        } else {
            this._stop();
        }
    }

    _onFrame() {
        if (this._gone)
            return;
        const dt = this._pacer.tick(GLib.get_monotonic_time());
        if (dt === 0)
            return;
        const goal = this._playing ? 1 : 0;
        this._gain += (goal - this._gain) * approach(this._playing ? 6 : 3.6, dt);
        if (Math.abs(goal - this._gain) < 5e-3)
            this._gain = goal;
        if (this._playing || this._gain > 0)
            this._clock += dt * (this._calm ? 0.45 : 1);
        this._syncState();
        if (this._gain === 0 && !this._playing)
            this._stop();
    }

    _release() {
        if (this._gone)
            return;
        this._gone = true;
        this._stop();
        St.Settings.get().disconnectObject(this);
        this.actor?.disconnectObject(this);
        if (this._timeline) {
            this._timeline.disconnectObject(this);
            this._timeline.actor = null;
            this._timeline = null;
        }
        if (this._effect) {
            this._effect.release();
            this._ringActor?.remove_effect(this._effect);
            this._effect = null;
        }
        this._ringActor = null;
        this._icon = null;
        this._pacer = null;
        this._energy = null;
        this._state = null;
        this.actor = null;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        const actor = this.actor;
        this._release();
        actor?.destroy();
    }
}
