// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {DEFAULT_PALETTE} from './palette.js';

/**
 * Draws the Spotify track Like heart icon with Cairo so liked/unliked state
 * uses the active cover accent when filled and a crisp outline when unliked.
 */
export class HeartIcon {
    constructor({size = 20, liked = false} = {}) {
        this._liked = Boolean(liked);
        this._rgb = DEFAULT_PALETTE[0];
        this._gone = false;

        this.actor = new St.DrawingArea({
            style_class: 'hippocrene-heart-icon',
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.actor.set_pivot_point(0.5, 0.5);
        this.actor.connectObject(
            'repaint', area => this._draw(area),
            'destroy', () => {
                this._gone = true;
            }, this);
    }

    setLiked(liked) {
        const next = Boolean(liked);
        if (this._gone || next === this._liked)
            return;
        this._liked = next;
        this.actor?.queue_repaint();
    }

    setColor(rgb) {
        const next = Array.isArray(rgb) && rgb.length >= 3 ? rgb : DEFAULT_PALETTE[0];
        if (this._gone)
            return;
        if (this._rgb[0] === next[0] && this._rgb[1] === next[1] && this._rgb[2] === next[2])
            return;
        this._rgb = next;
        if (this._liked)
            this.actor?.queue_repaint();
    }

    setSize(px) {
        if (this._gone || !this.actor || !(px > 0))
            return;
        this.actor.set_size(px, px);
        this.actor.queue_repaint();
    }

    _traceHeart(cr) {
        const r = Math.hypot(3.9, 3.9);
        cr.moveTo(20.8, 13.4);
        cr.arcNegative(16.9, 9.5, r, Math.PI / 4, -3 * Math.PI / 4);
        cr.lineTo(12, 6.7);
        cr.lineTo(11, 5.6);
        cr.arcNegative(7.1, 9.5, r, -Math.PI / 4, -5 * Math.PI / 4);
        cr.lineTo(12, 21.5);
        cr.closePath();
    }

    _draw(area) {
        if (this._gone)
            return;
        const cr = area.get_context();
        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;
            cr.scale(width / 24, height / 24);
            this._traceHeart(cr);
            if (this._liked) {
                const [r, g, b] = this._rgb;
                cr.setSourceRGBA(r, g, b, 1);
                cr.fillPreserve();
                cr.setLineWidth(1.4);
                cr.setLineJoin(Cairo.LineJoin.ROUND);
                cr.stroke();
            } else {
                const color = area.get_theme_node().get_foreground_color();
                if (color.alpha > 0) {
                    cr.setSourceRGBA(
                        color.red / 255,
                        color.green / 255,
                        color.blue / 255,
                        (color.alpha / 255) * 0.92
                    );
                } else {
                    cr.setSourceRGBA(223 / 255, 226 / 255, 232 / 255, 0.92);
                }
                cr.setLineWidth(1.88);
                cr.setLineJoin(Cairo.LineJoin.ROUND);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.stroke();
            }
        } finally {
            cr.$dispose();
        }
    }

    destroy() {
        if (!this._gone) {
            this._gone = true;
            if (this.actor) {
                this.actor.disconnectObject(this);
                this.actor.remove_all_transitions();
                this.actor.destroy();
            }
        }
        this.actor = null;
    }
}
