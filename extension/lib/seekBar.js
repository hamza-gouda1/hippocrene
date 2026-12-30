// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import {Emitter} from './signals.js';

import {FramePacer, approach, clamp} from './motionLogic.js';
import {SEEKBAR_DECLARATIONS, SEEKBAR_FRAGMENT} from './shaders.js';

const HEIGHT = 30;
const RADIUS = 5.5;
const RADIUS_HOT = 7.5;
const RADIUS_DRAG = 9;
const WAVE_HEIGHT = 2.4;
const WAVE_LENGTH = 92;
// Pixels per second. Slow enough to read as breathing, not as activity.
const WAVE_SPEED = 7;
const CALM_SHARE = 0.4;
const FPS = 30;
const SMALL_STEP_S = 5;
const BIG_STEP_S = 30;

const UNIFORM_NAMES = [
    'u_size_x', 'u_size_y', 'u_x0', 'u_x1', 'u_xh', 'u_cy',
    'u_scale', 'u_amp', 'u_phase', 'u_radius',
    'u_r', 'u_g', 'u_b', 'u_a', 'u_light', 'u_opacity',
];

let _basePipeline = null;
let _dummyTex = null;
let _uniformLocs = null;

function ensureSeekBarPipeline() {
    if (_basePipeline)
        return;
    const ctx = Clutter.get_default_backend().get_cogl_context();
    const tex = Cogl.Texture2D.new_from_data(ctx, 1, 1,
        Cogl.PixelFormat.RGBA_8888_PRE, 4, new Uint8Array([255, 255, 255, 255]));
    const base = Cogl.Pipeline.new(ctx);
    base.set_layer_texture(0, tex);
    base.set_blend('RGBA = ADD(SRC_COLOR, DST_COLOR*(1-SRC_COLOR[A]))');
    const fs = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, SEEKBAR_DECLARATIONS, null);
    fs.set_replace(SEEKBAR_FRAGMENT);
    base.add_snippet(fs);

    _uniformLocs = Object.create(null);
    for (const name of UNIFORM_NAMES)
        _uniformLocs[name] = base.get_uniform_location(name);
    _dummyTex = tex;
    _basePipeline = base;
}

const SeekBarActor = GObject.registerClass({
    Signals: {
        'repaint': {},
    },
}, class HippocreneSeekBarActor extends St.Widget {});

const SeekBarEffect = GObject.registerClass(
class HippocreneSeekBarEffect extends Clutter.Effect {
    _init(paintState) {
        super._init();
        this._paintState = paintState;
        ensureSeekBarPipeline();
        this._pipeline = _basePipeline.copy();
    }

    _setScalar(name, value) {
        const loc = _uniformLocs[name];
        if (loc >= 0)
            this._pipeline.set_uniform_1f(loc, value);
    }

    release() {
        this._pipeline = null;
        this._paintState = null;
    }

    vfunc_paint_node(node, _paintContext) {
        const actor = this.get_actor();
        if (!actor)
            return;
        node.add_child(new Clutter.ActorNode(actor, -1));
        actor.emit('repaint');
        if (!this._pipeline || !this._paintState)
            return;
        const alloc = actor.get_allocation_box();
        const width = alloc.get_width();
        const height = alloc.get_height();
        if (width <= 0 || height <= 0)
            return;
        const opacity = actor.get_paint_opacity() / 255;
        if (opacity <= 0)
            return;

        const state = this._paintState(width, height);
        const color = actor.get_theme_node().get_foreground_color();
        this._setScalar('u_size_x', width);
        this._setScalar('u_size_y', height);
        this._setScalar('u_x0', state.x0);
        this._setScalar('u_x1', state.x1);
        this._setScalar('u_xh', state.xh);
        this._setScalar('u_cy', state.cy);
        this._setScalar('u_scale', state.scale);
        this._setScalar('u_amp', state.amp);
        this._setScalar('u_phase', state.phase);
        this._setScalar('u_radius', state.radius);
        this._setScalar('u_r', color.red / 255);
        this._setScalar('u_g', color.green / 255);
        this._setScalar('u_b', color.blue / 255);
        this._setScalar('u_a', color.alpha / 255);
        this._setScalar('u_light', state.light ? 1 : 0);
        this._setScalar('u_opacity', opacity);

        const pipelineNode = new Clutter.PipelineNode(this._pipeline);
        node.add_child(pipelineNode);
        const box = new Clutter.ActorBox();
        box.set_origin(0, 0);
        box.set_size(width, height);
        pipelineNode.add_texture_rectangle(box, 0, 0, 1, 1);
    }
});

const _unitScale = () => 1;

export class SeekBar extends Emitter {
    /** `fraction()` returns the position from 0 to 1, or null when unknown. */
    constructor({fraction, scale = _unitScale}) {
        super();
        this._fraction = fraction;
        this._scale = scale;
        this._gone = false;
        this._shown = false;
        this._playing = false;
        this._calm = false;
        this._light = false;
        this._seekable = false;
        this._hover = false;
        this._focus = false;
        this._dragging = false;
        this._dragValue = 0;
        this._grab = null;
        this._phase = 0;
        this._amp = 0;
        this._radius = RADIUS;
        this._valueText = '';
        this._pacer = new FramePacer(FPS);
        this._animated = St.Settings.get().enable_animations;

        this.actor = new SeekBarActor({
            style_class: 'hippocrene-seekbar',
            reactive: true,
            can_focus: true,
            x_expand: true,
            accessible_role: Atk.Role.SLIDER,
            accessible_name: '',
        });
        this._effect = null;
        this._access = St.GenericAccessible.new_for_actor(this.actor);
        this.actor.set_accessible(this._access);
        this._accessIds = [
            this._access.connect('get-current-value', () => this._shownFraction()),
            this._access.connect('get-minimum-value', () => 0),
            this._access.connect('get-maximum-value', () => 1),
            this._access.connect('get-minimum-increment', () => 0.01),
            this._access.connect('set-current-value', (o, value) => {
                if (this._seekable && Number.isFinite(value))
                    this.emit('seek-requested', clamp(value, 0, 1));
            }),
        ];

        this._timeline = new Clutter.Timeline({
            actor: this.actor,
            duration: 1000,
            repeat_count: -1,
        });
        this._timeline.connectObject('new-frame', () => this._onFrame(), this);

        this.actor.connectObject(
            'notify::mapped', () => this._wake(),
            'notify::height', () => this._relayout(),
            'button-press-event', (a, event) => this._onPress(event),
            'button-release-event', (a, event) => this._onRelease(event),
            'motion-event', (a, event) => this._onMotion(event),
            'touch-event', (a, event) => this._onTouch(event),
            'key-press-event', (a, event) => this._onKey(event),
            'enter-event', () => this._setHot('_hover', true),
            'leave-event', () => this._setHot('_hover', false),
            'key-focus-in', () => this._setHot('_focus', true),
            'key-focus-out', () => this._setHot('_focus', false),
            'destroy', () => {
                this._gone = true;
                this._endDrag(false);
                this._stopTimeline();
                this._effect?.release();
                this._effect = null;
            },
            this);
        St.Settings.get().connectObject('notify::enable-animations', () => {
            this._animated = St.Settings.get().enable_animations;
            this._snap();
            this._wake();
        }, this);
        if (typeof global !== 'undefined' && global.stage) {
            St.ThemeContext.get_for_stage(global.stage).connectObject(
                'notify::scale-factor', () => this._relayout(), this);
        }
        this._relayout();
    }

    get dragging() {
        return this._dragging;
    }

    get seekable() {
        return this._seekable;
    }

    _relayout() {
        if (this._gone)
            return;
        this.actor.set_height(Math.round(HEIGHT * this._scale()));
    }

    setSeekable(seekable) {
        if (this._seekable === (seekable === true))
            return;
        this._seekable = seekable === true;
        if (!this._seekable)
            this.cancelDrag();
        this._redraw();
    }

    setPlaying(playing) {
        if (this._playing === (playing === true))
            return;
        this._playing = playing === true;
        this._wake();
    }

    setCalm(calm) {
        if (this._calm === (calm === true))
            return;
        this._calm = calm === true;
        this._wake();
    }

    setLight(light) {
        const next = light === true;
        if (this._light === next)
            return;
        this._light = next;
        this._redraw();
    }

    _ensureEffect() {
        if (this._effect || this._gone || !this.actor)
            return;
        this._effect = new SeekBarEffect((width, height) => this._paintState(width, height));
        this.actor.add_effect(this._effect);
    }

    setShown(shown) {
        if (this._shown === (shown === true))
            return;
        this._shown = shown === true;
        if (!this._shown) {
            this.cancelDrag();
            this._stopTimeline();
            return;
        }
        this._ensureEffect();
        this._snap();
        this._redraw();
        this._wake();
    }

    setText(name, text) {
        if (this._gone || !this._access)
            return;
        this.actor.accessible_name = name;
        this._valueText = text ?? '';
        this._access.accessible_description = this._valueText;
        this._access.notify('accessible-value');
    }

    /** Draws once now. The card calls it when the position jumps. */
    refresh() {
        this._redraw();
    }

    /** The handle's centre in stage coordinates. */
    handlePosition() {
        if (this._gone)
            return [0, 0];
        const [x, y] = this.actor.get_transformed_position();
        const [x0, x1] = this._span(this.actor.width);
        return [x + x0 + (x1 - x0) * this._shownFraction(), y + this.actor.height / 2];
    }

    cancelDrag() {
        this._endDrag(false);
    }

    _shownFraction() {
        if (this._dragging)
            return this._dragValue;
        if (!this._fraction)
            return 0;
        const f = this._fraction();
        return typeof f === 'number' && Number.isFinite(f) ? clamp(f, 0, 1) : 0;
    }

    _span(width) {
        const s = this._scale ? this._scale() : 1;
        const pad = RADIUS_DRAG * s;
        return [pad, Math.max(width - pad, pad)];
    }

    _targetRadius() {
        if (this._dragging)
            return RADIUS_DRAG;
        return this._seekable && (this._hover || this._focus) ? RADIUS_HOT : RADIUS;
    }

    _targetAmp() {
        if (!this._animated || !this._playing)
            return 0;
        return this._calm ? CALM_SHARE : 1;
    }

    _setHot(prop, value) {
        if (this[prop] === value)
            return;
        this[prop] = value;
        if (!this._animated) {
            this._snap();
            this._redraw();
        }
        this._wake();
    }

    _snap() {
        this._amp = this._targetAmp();
        this._radius = this._targetRadius();
    }

    _redraw() {
        if (this._gone || !this._shown || !this.actor.mapped)
            return;
        this._ensureEffect();
        this._effect?.queue_repaint();
    }

    _moving() {
        return Math.abs(this._amp - this._targetAmp()) > 0.002 ||
            Math.abs(this._radius - this._targetRadius()) > 0.02 ||
            this._targetAmp() > 0;
    }

    _wake() {
        if (this._gone || !this._timeline)
            return;
        const run = this._shown && this.actor.mapped && this._animated &&
            this._moving();
        if (run && !this._timeline.is_playing()) {
            this._pacer.reset();
            this._timeline.start();
        } else if (!run) {
            if (this._timeline.is_playing())
                this._stopTimeline();
            this._snap();
            this._redraw();
        }
    }

    _stopTimeline() {
        if (this._timeline?.is_playing())
            this._timeline.stop();
    }

    _onFrame() {
        if (this._gone)
            return;
        const dt = this._pacer.tick(GLib.get_monotonic_time());
        if (dt === 0)
            return;
        this._phase = (this._phase + dt * WAVE_SPEED) % WAVE_LENGTH;
        this._amp += (this._targetAmp() - this._amp) * approach(5, dt);
        this._radius += (this._targetRadius() - this._radius) * approach(24, dt);
        if (!this._moving()) {
            this._snap();
            this._stopTimeline();
        }
        this._effect?.queue_repaint();
    }

    _paintState(width, height) {
        const s = this._scale ? this._scale() : 1;
        const [x0, x1] = this._span(width);
        const cy = height / 2;
        const frac = this._shownFraction();
        const xh = x0 + (x1 - x0) * frac;
        return {
            x0, x1, xh, cy,
            scale: s,
            amp: WAVE_HEIGHT * s * this._amp,
            phase: this._phase * s,
            radius: this._radius,
            light: this._light,
        };
    }

    // Time runs left to right on the line, in every text direction, as it does
    // on a media timeline. So Left always goes back, even in a layout that is
    // otherwise mirrored.
    _onKey(event) {
        if (this._gone)
            return Clutter.EVENT_PROPAGATE;
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_Escape && this._dragging) {
            this.cancelDrag();
            return Clutter.EVENT_STOP;
        }
        if (!this._seekable)
            return Clutter.EVENT_PROPAGATE;
        let seconds = 0;
        if (key === Clutter.KEY_Right)
            seconds = SMALL_STEP_S;
        else if (key === Clutter.KEY_Left)
            seconds = -SMALL_STEP_S;
        else if (key === Clutter.KEY_Page_Up)
            seconds = BIG_STEP_S;
        else if (key === Clutter.KEY_Page_Down)
            seconds = -BIG_STEP_S;
        if (seconds === 0)
            return Clutter.EVENT_PROPAGATE;
        this.emit('step-requested', seconds);
        return Clutter.EVENT_STOP;
    }

    _valueAt(absX) {
        const [ok, x] = this.actor.transform_stage_point(absX, 0);
        const [x0, x1] = this._span(this.actor.width);
        if (!ok || x1 <= x0)
            return 0;
        return clamp((x - x0) / (x1 - x0), 0, 1);
    }

    _onPress(event) {
        if (this._gone)
            return Clutter.EVENT_PROPAGATE;
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        return this._beginDrag(event);
    }

    _beginDrag(event) {
        if (!this._seekable || this._dragging || this._gone)
            return Clutter.EVENT_PROPAGATE;
        this._grab = global.stage.grab(this.actor);
        if (!this._grab)
            return Clutter.EVENT_PROPAGATE;
        this._grab.connectObject('notify::revoked', () => {
            if (this._grab?.revoked)
                this._endDrag(false);
        }, this);
        this._sequence = event.get_event_sequence?.() ?? null;
        this._dragging = true;
        this._moveTo(event);
        this._setHot('_hover', true);
        this._wake();
        return Clutter.EVENT_STOP;
    }

    _moveTo(event) {
        const [x] = event.get_coords();
        this._dragValue = this._valueAt(x);
        this.emit('drag-updated', this._dragValue);
        this._redraw();
    }

    _onMotion(event) {
        if (this._gone || !this._dragging || this._sequence)
            return Clutter.EVENT_PROPAGATE;
        this._moveTo(event);
        return Clutter.EVENT_STOP;
    }

    _onRelease() {
        if (this._gone || !this._dragging || this._sequence)
            return Clutter.EVENT_PROPAGATE;
        this._endDrag(true);
        return Clutter.EVENT_STOP;
    }

    _onTouch(event) {
        if (this._gone)
            return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (!this._dragging) {
            if (type === Clutter.EventType.TOUCH_BEGIN)
                return this._beginDrag(event);
            return Clutter.EVENT_PROPAGATE;
        }
        const slot = event.get_event_sequence()?.get_slot();
        if (!this._sequence || slot !== this._sequence.get_slot())
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.TOUCH_UPDATE)
            this._moveTo(event);
        else if (type === Clutter.EventType.TOUCH_END)
            this._endDrag(true);
        else if (type === Clutter.EventType.TOUCH_CANCEL)
            this._endDrag(false);
        return Clutter.EVENT_STOP;
    }

    // Nothing is sought until the finger or button is released, and only then
    // if the drag was not cancelled.
    _endDrag(commit) {
        if (!this._dragging)
            return;
        const value = this._dragValue;
        this._dragging = false;
        this._sequence = null;
        const grab = this._grab;
        this._grab = null;
        if (grab) {
            grab.disconnectObject(this);
            grab.dismiss();
        }
        this.emit('drag-ended');
        if (!this._gone) {
            this._wake();
            this._redraw();
        }
        if (commit && this._seekable)
            this.emit('seek-requested', value);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._endDrag(false);
        const timeline = this._timeline;
        this._timeline = null;
        if (timeline) {
            timeline.stop();
            timeline.disconnectObject(this);
            timeline.actor = null;
        }
        St.Settings.get().disconnectObject(this);
        if (typeof global !== 'undefined' && global.stage)
            St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        if (this._access) {
            for (const id of this._accessIds ?? [])
                this._access.disconnect(id);
            this._accessIds = [];
            this._access = null;
        }
        if (this._effect) {
            this._effect.release();
            if (!this._gone)
                this.actor.remove_effect(this._effect);
            this._effect = null;
        }
        if (!this._gone) {
            this._gone = true;
            this.actor.disconnectObject(this);
            this.actor.destroy();
        }
        this._effect = null;
        this.actor = null;
        this._fraction = null;
        this._scale = null;
        this.disconnectAll();
    }
}
