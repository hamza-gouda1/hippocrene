// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {FramePacer, approach, lerpPlayPolygons} from './motionLogic.js';

const FPS = 60;
const MORPH_RATE = 16;

export class PlayIcon {
    constructor({size = 26, playing = false} = {}) {
        this._morph = playing ? 1 : 0;
        this._goal = this._morph;
        this._shown = false;
        this._gone = false;
        this._pacer = new FramePacer(FPS);

        this.actor = new St.DrawingArea({
            style_class: 'hippocrene-play-icon',
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timeline = new Clutter.Timeline({
            actor: this.actor,
            duration: 1000,
            repeat_count: -1,
        });
        this._timeline.connectObject('new-frame', () => this._onFrame(), this);
        this.actor.connectObject(
            'repaint', area => this._draw(area),
            'notify::mapped', () => this._wake(),
            'destroy', () => {
                this._gone = true;
                this._stop();
            }, this);
        St.Settings.get().connectObject('notify::enable-animations', () => {
            if (!St.Settings.get().enable_animations)
                this._snap();
        }, this);
    }

    get morph() {
        return this._morph;
    }

    setPlaying(playing, instant = false) {
        if (this._gone)
            return;
        this._goal = playing === true ? 1 : 0;
        if (instant || !this._shown || !this.actor?.mapped ||
            !St.Settings.get().enable_animations) {
            this._snap();
            return;
        }
        this._wake();
    }

    setShown(shown) {
        if (this._gone)
            return;
        this._shown = shown === true;
        if (!this._shown) {
            this._snap();
            return;
        }
        this.actor?.queue_repaint();
        this._wake();
    }

    setSize(px) {
        if (this._gone || !this.actor || !(px > 0))
            return;
        this.actor.set_size(px, px);
        this.actor.queue_repaint();
    }

    _stop() {
        if (this._timeline?.is_playing())
            this._timeline.stop();
    }

    _snap() {
        this._stop();
        this._morph = this._goal;
        if (!this._gone)
            this.actor?.queue_repaint();
    }

    _wake() {
        if (this._gone || !this._timeline)
            return;
        const need = this._shown && this.actor?.mapped &&
            St.Settings.get().enable_animations &&
            Math.abs(this._goal - this._morph) >= 0.002;
        if (need) {
            if (!this._timeline.is_playing()) {
                this._pacer.reset();
                this._timeline.start();
            }
        } else {
            this._snap();
        }
    }

    _onFrame() {
        if (this._gone)
            return;
        const dt = this._pacer.tick(GLib.get_monotonic_time());
        if (dt === 0)
            return;
        this._morph += (this._goal - this._morph) * approach(MORPH_RATE, dt);
        if (Math.abs(this._goal - this._morph) < 0.002) {
            this._snap();
            return;
        }
        this.actor?.queue_repaint();
    }

    _draw(area) {
        if (this._gone)
            return;
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        if (width <= 0 || height <= 0) {
            cr.$dispose();
            return;
        }
        const color = area.get_theme_node().get_foreground_color();
        cr.scale(width / 24, height / 24);
        cr.setSourceRGBA(color.red / 255, color.green / 255,
            color.blue / 255, color.alpha / 255);
        for (const poly of lerpPlayPolygons(this._morph)) {
            cr.moveTo(poly[0][0], poly[0][1]);
            for (let i = 1; i < poly.length; i++)
                cr.lineTo(poly[i][0], poly[i][1]);
            cr.closePath();
            cr.fill();
        }
        cr.$dispose();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._stop();
        const timeline = this._timeline;
        this._timeline = null;
        if (timeline) {
            timeline.disconnectObject(this);
            timeline.actor = null;
        }
        St.Settings.get().disconnectObject(this);
        if (!this._gone && this.actor) {
            this._gone = true;
            this.actor.disconnectObject(this);
            this.actor.destroy();
        }
        this.actor = null;
    }
}
