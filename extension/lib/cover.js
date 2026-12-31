// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {approach, clamp, FramePacer} from './motionLogic.js';
import {MELT_DIRECT_DECLARATIONS, MELT_DIRECT_FRAGMENT} from './shaders.js';

const MELT_SECONDS = 1.05;
const FPS = 60;
const DIRECT_UNIFORMS = [
    'u_size_x', 'u_size_y', 'u_radius', 'u_progress',
    'u_direction', 'u_incoming', 'u_gain', 'u_opacity',
];

let _basePipeline = null;
let _dummyTex = null;
let _uniformLocs = null;

function ensureDirectPipeline() {
    if (_basePipeline)
        return;
    const ctx = Clutter.get_default_backend().get_cogl_context();
    const tex = Cogl.Texture2D.new_from_data(ctx, 1, 1,
        Cogl.PixelFormat.RGBA_8888_PRE, 4, new Uint8Array([255, 255, 255, 255]));
    const base = Cogl.Pipeline.new(ctx);
    base.set_layer_texture(0, tex);
    base.set_blend('RGBA = ADD(SRC_COLOR, DST_COLOR*(1-SRC_COLOR[A]))');
    const fs = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, MELT_DIRECT_DECLARATIONS, null);
    fs.set_replace(MELT_DIRECT_FRAGMENT);
    base.add_snippet(fs);

    _uniformLocs = Object.create(null);
    for (const name of DIRECT_UNIFORMS)
        _uniformLocs[name] = base.get_uniform_location(name);
    _dummyTex = tex;
    _basePipeline = base;
}

export const ImageMeltEffect = GObject.registerClass(
class HippocreneImageMeltEffect extends Clutter.Effect {
    _init(texture) {
        super._init();
        ensureDirectPipeline();
        this._texture = texture;
        this._pipeline = _basePipeline.copy();
        this._pipeline.set_layer_texture(0, texture);
        this._pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        this._pipeline.set_layer_filters(0,
            Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        this._paintBox = new Clutter.ActorBox();
    }

    get texture() {
        return this._texture;
    }

    setTexture(texture) {
        this._texture = texture;
        if (this._pipeline && texture)
            this._pipeline.set_layer_texture(0, texture);
    }

    _setScalar(name, value) {
        if (!this._pipeline)
            return;
        const loc = _uniformLocs[name];
        if (loc >= 0)
            this._pipeline.set_uniform_1f(loc, value);
    }

    setParams({width, height, radius, progress, direction, incoming, gain}) {
        this._setScalar('u_size_x', width);
        this._setScalar('u_size_y', height);
        this._setScalar('u_radius', radius);
        this._setScalar('u_progress', progress);
        this._setScalar('u_direction', direction);
        this._setScalar('u_incoming', incoming);
        this._setScalar('u_gain', gain);
    }

    release() {
        this._pipeline = null;
        this._texture = null;
        this._paintBox = null;
    }

    vfunc_paint_node(node, _paintContext) {
        const actor = this.get_actor();
        if (!actor || !this._pipeline)
            return;
        const alloc = actor.get_allocation_box();
        const width = alloc.get_width();
        const height = alloc.get_height();
        if (width <= 0 || height <= 0)
            return;
        const opacity = actor.get_paint_opacity() / 255;
        if (opacity <= 0)
            return;
        this._setScalar('u_opacity', opacity);
        const pipelineNode = new Clutter.PipelineNode(this._pipeline);
        node.add_child(pipelineNode);
        const box = this._paintBox;
        box.set_origin(0, 0);
        box.set_size(width, height);
        pipelineNode.add_texture_rectangle(box, 0, 0, 1, 1);
    }
});

/** The largest centred part of `pixbuf` with the given aspect ratio. */
export function cropTo(pixbuf, aspect) {
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    let w = width;
    let h = height;
    if (width / height > aspect)
        w = clamp(Math.round(height * aspect), 1, width);
    else
        h = clamp(Math.round(width / aspect), 1, height);
    if (w === width && h === height)
        return pixbuf;
    return pixbuf.new_subpixbuf((width - w) >> 1, (height - h) >> 1, w, h).copy();
}

export function textureFor(pixbuf) {
    const ctx = Clutter.get_default_backend().get_cogl_context();
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    return Cogl.Texture2D.new_from_data(ctx, width, height,
        pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
        pixbuf.get_rowstride(), pixbuf.get_pixels());
}

/**
 * A cover that melts into the next one.
 *
 * The new cover fades in, through a moving noise front, above the old one, which
 * stays opaque until it is fully hidden. Both use the same noise, so the result
 * is the same as blending two textures in one shader.
 */
export class Cover {
    constructor({size, radius}) {
        this._radius = radius;
        this._front = null;
        this._back = null;
        this._pixbuf = undefined;
        this._progress = 1;
        this._direction = 1;
        this._playing = true;
        this._light = false;
        this._gain = 1;
        this._pacer = new FramePacer(FPS);

        this.actor = new St.Widget({
            style_class: 'hippocrene-cover',
            layout_manager: new Clutter.BinLayout(),
            width: size,
            height: size,
            // Set, not left to default: otherwise the layers' own expand flags
            // reach the parent, which then stretches the cover.
            x_expand: false,
            y_expand: false,
        });
        this._timeline = null;
        this._frameId = 0;
        this._actorIds = [
            this.actor.connect('notify::size', () => this._apply()),
            // A hidden cover gets no frames, so finish the change right away
            // instead of holding on to the old image.
            this.actor.connect('notify::mapped', () => {
                if (!this.actor.mapped)
                    this._finish();
            }),
            this.actor.connect('destroy', () => this._release()),
        ];
        St.Settings.get().connectObject('notify::enable-animations', () => {
            if (!this._canAnimate)
                this._finish();
        }, this);
    }

    /**
     * @param {GdkPixbuf.Pixbuf|null} pixbuf null shows a music icon
     * @param {number} direction 1 when moving forward, -1 when moving back
     */
    show(pixbuf, direction = 1) {
        if (!this.actor || pixbuf === this._pixbuf)
            return;
        this._dropBack();
        this._pixbuf = pixbuf;
        this._back = this._front;
        this._front = this._makeLayer(pixbuf);
        this.actor.add_child(this._front.actor);
        this._direction = direction < 0 ? -1 : 1;
        this._progress = 0;
        if (!this._back || !this._canAnimate) {
            this._finish();
            return;
        }
        this._apply();
        this._start();
    }

    /** Paused covers lose some of their colour. */
    setPlaying(playing) {
        if (!this.actor || playing === this._playing)
            return;
        this._playing = playing;
        if (this._canAnimate)
            this._start();
        else
            this._finish();
    }

    setLight(light) {
        if (!this.actor)
            return;
        const next = Boolean(light);
        if (next === this._light)
            return;
        this._light = next;
        for (const layer of [this._back, this._front]) {
            if (layer && !layer.effect)
                layer.actor.style = this._emptyStyle(layer.lastRadius);
        }
    }

    _emptyStyle(rounded) {
        if (this._light)
            return `background-color: #e6ddd0; color: #5c4e47; border-radius: ${rounded}px;`;
        return `background-color: #262b36; color: #dfe2e8; border-radius: ${rounded}px;`;
    }

    get texture() {
        return this._front?.effect?.texture ?? null;
    }

    setSize(width, height) {
        this.actor?.set_size(width, height);
    }

    destroy() {
        this._dropBack();
        this._dropLayer(this._front);
        this._front = null;
        this.actor?.destroy();
    }

    get _canAnimate() {
        return this.actor.mapped && St.Settings.get().enable_animations;
    }

    _makeLayer(pixbuf) {
        if (pixbuf instanceof GdkPixbuf.Pixbuf &&
            pixbuf.get_width() > 0 && pixbuf.get_height() > 0) {
            try {
                const [width, height] = this.actor.get_size();
                const aspect = width > 0 && height > 0 ? width / height : 1;
                const texture = textureFor(cropTo(pixbuf, aspect));
                const actor = new St.Widget({
                    style_class: 'hippocrene-cover-layer',
                    x_expand: true,
                    y_expand: true,
                });
                const effect = new ImageMeltEffect(texture);
                actor.add_effect(effect);
                return {actor, effect};
            } catch (e) {
                // Fall back to the empty icon when a cover fails to upload.
            }
        }
        const rounded = Math.round(this._radius);
        const actor = new St.Bin({
            style_class: 'hippocrene-cover-layer hippocrene-cover-empty',
            style: this._emptyStyle(rounded),
            x_expand: true,
            y_expand: true,
            child: new St.Icon({
                icon_name: 'audio-x-generic-symbolic',
                icon_size: Math.max(12, Math.round(this.actor.width * 0.36 /
                    St.ThemeContext.get_for_stage(global.stage).scale_factor)),
            }),
        });
        return {actor, effect: null, lastRadius: rounded};
    }

    _start() {
        if (!this.actor)
            return;
        if (!this._timeline) {
            this._timeline = new Clutter.Timeline({
                actor: this.actor,
                duration: 1000,
                repeat_count: -1,
            });
            this._frameId = this._timeline.connect('new-frame', () => this._onFrame());
        }
        if (this._timeline.is_playing())
            return;
        this._pacer.reset();
        this._timeline.start();
    }

    _onFrame() {
        if (!this.actor)
            return;
        const dt = this._pacer.tick(GLib.get_monotonic_time());
        if (dt === 0)
            return;
        const goal = this._playing ? 1 : 0;
        this._gain += (goal - this._gain) * approach(7, dt);
        if (Math.abs(goal - this._gain) < 5e-3)
            this._gain = goal;
        this._progress = Math.min(1, this._progress + dt / MELT_SECONDS);
        if (this._progress === 1)
            this._dropBack();
        this._apply();
        if (this._progress === 1 && this._gain === goal)
            this._timeline.stop();
    }

    _finish() {
        if (!this.actor)
            return;
        this._timeline?.stop();
        this._progress = 1;
        this._gain = this._playing ? 1 : 0;
        this._dropBack();
        this._apply();
    }

    _dropLayer(layer) {
        if (!layer)
            return;
        if (layer.effect) {
            layer.effect.release?.();
            layer.actor.remove_effect(layer.effect);
        }
        layer.actor.destroy();
    }

    _dropBack() {
        const back = this._back;
        this._back = null;
        this._dropLayer(back);
    }

    _apply() {
        const [width, height] = this.actor.get_size();
        const t = this._progress;
        const eased = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
        const w = Math.max(1, width);
        const h = Math.max(1, height);
        const radius = Math.min(this._radius, width / 2, height / 2);
        const rounded = Math.round(radius);
        for (const layer of [this._back, this._front]) {
            if (!layer)
                continue;
            const fx = layer.effect;
            if (!fx) {
                if (layer.lastRadius !== rounded) {
                    layer.lastRadius = rounded;
                    layer.actor.style = this._emptyStyle(rounded);
                }
                layer.actor.opacity = layer === this._front ? Math.round(eased * 255) : 255;
                continue;
            }
            fx.setParams({
                width: w,
                height: h,
                radius,
                progress: eased,
                direction: this._direction,
                incoming: layer === this._front ? 1 : 0,
                gain: this._gain,
            });
            if (fx.queue_repaint)
                fx.queue_repaint();
            else
                layer.actor.queue_redraw();
        }
    }

    _release() {
        if (!this.actor)
            return;
        St.Settings.get().disconnectObject(this);
        if (this._timeline) {
            this._timeline.stop();
            this._timeline.disconnect(this._frameId);
            this._timeline.actor = null;
            this._timeline = null;
            this._frameId = 0;
        }
        for (const id of this._actorIds)
            this.actor.disconnect(id);
        this._actorIds = [];
        this._back?.effect?.release?.();
        this._front?.effect?.release?.();
        this._front = null;
        this._back = null;
        this._pixbuf = null;
        this.actor = null;
    }
}
