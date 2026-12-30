// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

const DEFAULT_STROKE = 1.55;
// Matches Cairo.LineCap.ROUND and Cairo.LineJoin.ROUND without importing cairo at enable time.
const LINE_CAP_ROUND = 1;
const LINE_JOIN_ROUND = 1;

function _roundedRect(cr, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rr, y + rr, rr, -Math.PI / 2, 0);
    cr.arc(x + w - rr, y + h - rr, rr, 0, Math.PI / 2);
    cr.arc(x + rr, y + h - rr, rr, Math.PI / 2, Math.PI);
    cr.arc(x + rr, y + rr, rr, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

function _drawGlyph(cr, kind, strokeWidth) {
    switch (kind) {
    case 'chevron':
        cr.moveTo(3.4, 5.8);
        cr.lineTo(8.0, 10.4);
        cr.lineTo(12.6, 5.8);
        cr.stroke();
        break;
    case 'queue': {
        const r = Math.max(0.75, strokeWidth * 0.56);
        for (const [y, xEnd] of [[4.0, 13.6], [8.0, 13.6], [12.0, 11.4]]) {
            cr.newPath();
            cr.arc(2.4, y, r, 0, Math.PI * 2);
            cr.fill();
            cr.moveTo(5.6, y);
            cr.lineTo(xEnd, y);
            cr.stroke();
        }
        break;
    }
    case 'lyrics':
        cr.moveTo(4.4, 2.2);
        cr.lineTo(11.6, 2.2);
        cr.arc(11.6, 4.6, 2.4, -Math.PI / 2, 0);
        cr.lineTo(14.0, 8.6);
        cr.arc(11.6, 8.6, 2.4, 0, Math.PI / 2);
        cr.lineTo(6.6, 11.0);
        cr.lineTo(3.4, 13.8);
        cr.lineTo(3.4, 10.8);
        cr.arc(4.4, 8.6, 2.4, Math.PI * 0.64, Math.PI);
        cr.lineTo(2.0, 4.6);
        cr.arc(4.4, 4.6, 2.4, Math.PI, 3 * Math.PI / 2);
        cr.closePath();
        cr.stroke();
        cr.moveTo(5.0, 5.6);
        cr.lineTo(11.0, 5.6);
        cr.moveTo(5.0, 8.3);
        cr.lineTo(9.2, 8.3);
        cr.stroke();
        break;
    case 'speaker':
        cr.moveTo(2.2, 6.2);
        cr.lineTo(4.9, 6.2);
        cr.lineTo(8.2, 3.3);
        cr.lineTo(8.2, 12.7);
        cr.lineTo(4.9, 9.8);
        cr.lineTo(2.2, 9.8);
        cr.closePath();
        cr.stroke();
        cr.newPath();
        cr.arc(8.6, 8.0, 2.9, -0.68, 0.68);
        cr.stroke();
        cr.newPath();
        cr.arc(8.6, 8.0, 5.3, -0.68, 0.68);
        cr.stroke();
        break;
    case 'headphones':
    case 'headset':
        cr.newPath();
        cr.arc(8.0, 8.6, 5.4, Math.PI, 2 * Math.PI);
        cr.stroke();
        _roundedRect(cr, 2.6, 8.4, 2.1, 4.4, 1.0);
        cr.stroke();
        _roundedRect(cr, 11.3, 8.4, 2.1, 4.4, 1.0);
        cr.stroke();
        if (kind === 'headset') {
            cr.moveTo(12.6, 12.2);
            cr.curveTo(12.6, 13.7, 11.0, 14.1, 9.0, 14.1);
            cr.stroke();
        }
        break;
    case 'display':
        _roundedRect(cr, 2.0, 2.8, 12.0, 8.2, 1.5);
        cr.stroke();
        cr.moveTo(8.0, 11.0);
        cr.lineTo(8.0, 13.2);
        cr.moveTo(5.2, 13.2);
        cr.lineTo(10.8, 13.2);
        cr.stroke();
        break;
    case 'check':
        cr.moveTo(3.2, 8.4);
        cr.lineTo(6.5, 11.7);
        cr.lineTo(12.8, 4.7);
        cr.stroke();
        break;
    default:
        break;
    }
}

/**
 * Resolution-independent 16x16 hairline geometric symbolic icon rendered with
 * Cairo inside `vfunc_repaint()` — uniform 1.5-1.6 px logical stroke weight,
 * zero timelines/timers, zero extra signal connections.
 */
export const HairlineIcon = GObject.registerClass(
class HippocreneHairlineIcon extends St.DrawingArea {
    _init({kind = 'chevron', size = 16, stroke = DEFAULT_STROKE, style_class = '', ...rest} = {}) {
        const clampedStroke = Math.min(1.6, Math.max(1.5, Number.isFinite(stroke) ? stroke : DEFAULT_STROKE));
        const logicalSize = Number.isFinite(size) && size > 0 ? size : 16;
        const scale = St.ThemeContext.get_for_stage(global.stage)?.scale_factor || 1;
        const px = Math.round(logicalSize * scale);
        super._init({
            style_class,
            width: px,
            height: px,
            reactive: false,
            can_focus: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            ...rest,
        });
        this.set_pivot_point(0.5, 0.5);
        this._kind = kind;
        this._logicalSize = logicalSize;
        this._stroke = clampedStroke;
        this._expanded = false;
    }

    get kind() {
        return this._kind;
    }

    setKind(kind) {
        if (!kind || kind === this._kind)
            return;
        this._kind = kind;
        this.queue_repaint();
    }

    setLogicalSize(px, scale = 1) {
        if (!(px > 0))
            return;
        const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
        this._logicalSize = px;
        const size = Math.round(px * s);
        this.set_size(size, size);
        this.queue_repaint();
    }

    setExpanded(expanded, animate = true, durationMs = 220) {
        const next = Boolean(expanded);
        this._expanded = next;
        const target = next ? 180 : 0;
        this.remove_all_transitions();
        if (animate && this.mapped && St.Settings.get().enable_animations) {
            this.ease({
                rotation_angle_z: target,
                duration: durationMs,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
            });
        } else {
            this.rotation_angle_z = target;
        }
    }

    vfunc_has_overlaps() {
        return false;
    }

    vfunc_repaint() {
        const [width, height] = this.get_surface_size();
        if (width <= 0 || height <= 0)
            return;
        const cr = this.get_context();
        try {
            const color = this.get_theme_node().get_foreground_color();
            const strokeWidth = this._stroke * (16 / this._logicalSize);
            cr.scale(width / 16, height / 16);
            cr.setSourceRGBA(
                color.red / 255,
                color.green / 255,
                color.blue / 255,
                color.alpha / 255
            );
            cr.setLineWidth(strokeWidth);
            cr.setLineCap(LINE_CAP_ROUND);
            cr.setLineJoin(LINE_JOIN_ROUND);
            _drawGlyph(cr, this._kind, strokeWidth);
        } finally {
            cr.$dispose();
        }
    }
});
