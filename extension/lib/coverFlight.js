// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ImageMeltEffect, cropTo, textureFor} from './cover.js';
import {FramePacer, clamp, interpolateFlightRect} from './motionLogic.js';

const FPS = 60;

function _validRect(rect) {
    return !!rect &&
        Number.isFinite(rect.x) && Number.isFinite(rect.y) &&
        Number.isFinite(rect.width) && Number.isFinite(rect.height) &&
        rect.width > 0 && rect.height > 0;
}

function _copyRect(rect) {
    if (!_validRect(rect))
        return null;
    return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        radius: Number.isFinite(rect.radius) && rect.radius >= 0 ? rect.radius : 0,
    };
}

/**
 * Single temporary actor flying the cover art directly on `uiGroup` between
 * the panel thumbnail and the card cover slot. Owned solely by `Notch`.
 */
export class CoverFlight {
    constructor() {
        this._actor = null;
        this._effect = null;
        this._empty = null;
        this._lastEmptyRadius = -1;
        this._timeline = null;
        this._pacer = new FramePacer(FPS);
        this._active = false;
        this._from = null;
        this._getTarget = null;
        this._current = null;
        this._lastLanded = null;
        this._startUs = 0;
        this._durationMs = 540;
        this._gain = 1;
        this._pixbuf = null;
        this._onEnd = null;
        this._guardTimer = 0;
        this._destroyed = false;

        St.Settings.get().connectObject('notify::enable-animations', () => {
            if (!St.Settings.get().enable_animations)
                this.cancel();
        }, this);
    }

    get active() {
        return this._active;
    }

    get actor() {
        return this._actor;
    }

    get currentRect() {
        return this._current ? {...this._current} : null;
    }

    get lastLandedRect() {
        return this._lastLanded ? {...this._lastLanded} : null;
    }

    fly({from, getTarget, pixbuf = null, texture = null, gain = 1, durationMs = 540, onEnd = null}) {
        const activeCb = this._onEnd;
        if (this._destroyed || !St.Settings.get().enable_animations) {
            this.cancel();
            if (activeCb !== onEnd)
                onEnd?.();
            return false;
        }
        const start = this._active && this._current ? {...this._current} : _copyRect(from);
        let target = null;
        try {
            target = getTarget?.();
        } catch (e) {
            target = null;
        }
        if (!_validRect(start) || !_validRect(target)) {
            this.cancel();
            if (activeCb !== onEnd)
                onEnd?.();
            return false;
        }

        const nowUs = GLib.get_monotonic_time();
        this._from = start;
        this._getTarget = getTarget;
        this._durationMs = Math.max(1, durationMs);
        this._startUs = nowUs;
        this._onEnd = onEnd;
        this._active = true;

        if (!this._actor) {
            this._actor = new St.Widget({
                style_class: 'hippocrene-cover-flight',
                layout_manager: new Clutter.BinLayout(),
                reactive: false,
                can_focus: false,
            });
            this._actor.connectObject('notify::mapped', () => {
                if (this._active && !this._actor.mapped)
                    this.cancel();
            }, this);
            Main.layoutManager.uiGroup.add_child(this._actor);
        }
        if (!this._timeline) {
            this._timeline = new Clutter.Timeline({
                actor: this._actor,
                duration: 1000,
                repeat_count: -1,
            });
            this._timeline.connectObject('new-frame', () => this._onFrame(), this);
        }

        this._applyCover(pixbuf, gain, texture);
        if (!this._apply(0)) {
            this.cancel();
            return false;
        }
        this._clearGuardTimer();
        this._guardTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._durationMs + 500, () => {
            this._guardTimer = 0;
            if (this._active)
                this.cancel();
            return GLib.SOURCE_REMOVE;
        });
        this._pacer.reset();
        this._pacer.tick(nowUs);
        if (!this._timeline.is_playing())
            this._timeline.start();
        return true;
    }

    updateCover(pixbuf, gain = this._gain, texture = null) {
        if (this._destroyed)
            return;
        this._applyCover(pixbuf, gain, texture);
        if (this._active && this._current)
            this._applyCurrent();
    }

    _applyCover(pixbuf, gain = this._gain, texture = null) {
        this._pixbuf = pixbuf;
        this._gain = Number.isFinite(gain) ? clamp(gain, 0, 1) : 1;
        if (!this._actor || !this._active)
            return;

        if (texture || (pixbuf instanceof GdkPixbuf.Pixbuf &&
            pixbuf.get_width() > 0 && pixbuf.get_height() > 0)) {
            if (this._empty) {
                this._empty.destroy();
                this._empty = null;
                this._lastEmptyRadius = -1;
            }
            try {
                let tex = texture;
                if (!tex) {
                    const ref = this._safeTarget() ?? this._current ?? this._from;
                    const aspect = ref && ref.height > 0 ? ref.width / ref.height : 1;
                    tex = textureFor(cropTo(pixbuf, aspect));
                }
                if (this._effect) {
                    this._effect.setTexture(tex);
                } else {
                    this._effect = new ImageMeltEffect(tex);
                    this._actor.add_effect(this._effect);
                }
                this._applyCurrent();
                return;
            } catch (e) {
                // Fall back to empty placeholder if texture upload fails.
            }
        }

        if (this._effect) {
            this._effect.release();
            this._actor.remove_effect(this._effect);
            this._effect = null;
        }
        if (!this._empty) {
            const ref = this._safeTarget() ?? this._current ?? this._from;
            const px = Math.max(12, Math.round((ref?.width ?? 48) * 0.36 /
                St.ThemeContext.get_for_stage(global.stage).scale_factor));
            this._empty = new St.Bin({
                style_class: 'hippocrene-cover-empty',
                x_expand: true,
                y_expand: true,
                child: new St.Icon({
                    icon_name: 'audio-x-generic-symbolic',
                    icon_size: px,
                }),
            });
            this._lastEmptyRadius = -1;
            this._actor.add_child(this._empty);
        }
        this._applyCurrent();
    }

    _safeTarget() {
        try {
            const t = this._getTarget?.();
            return _validRect(t) ? t : null;
        } catch (e) {
            return null;
        }
    }

    _applyCurrent() {
        if (!this._active)
            return;
        const progress = clamp((GLib.get_monotonic_time() - this._startUs) /
            (this._durationMs * 1000), 0, 1);
        this._apply(progress);
    }

    _onFrame() {
        if (!this._active || this._destroyed)
            return;
        if (!St.Settings.get().enable_animations) {
            this.cancel();
            return;
        }
        const nowUs = GLib.get_monotonic_time();
        if (this._pacer.tick(nowUs) === 0)
            return;
        const progress = clamp((nowUs - this._startUs) / (this._durationMs * 1000), 0, 1);
        if (!this._apply(progress)) {
            this.cancel();
            return;
        }
        if (progress >= 1) {
            this._lastLanded = this._current ? {...this._current} : null;
            this._clear(true);
        }
    }

    _apply(progress) {
        if (!this._actor || !this._from)
            return false;
        const to = this._safeTarget();
        if (!to)
            return false;
        const rect = interpolateFlightRect(this._from, to, progress);
        this._current = rect;
        this._actor.set_position(rect.x, rect.y);
        this._actor.set_size(rect.width, rect.height);
        const radius = Math.min(rect.radius, rect.width / 2, rect.height / 2);
        if (this._effect) {
            this._effect.setParams({
                width: rect.width,
                height: rect.height,
                radius,
                progress: 1,
                direction: 1,
                incoming: 1,
                gain: this._gain,
            });
            this._actor.queue_redraw();
        } else if (this._empty) {
            const ir = Math.round(radius);
            if (ir !== this._lastEmptyRadius) {
                this._lastEmptyRadius = ir;
                this._empty.style = `border-radius: ${ir}px;`;
            }
        }
        return true;
    }

    _clearGuardTimer() {
        if (this._guardTimer) {
            GLib.source_remove(this._guardTimer);
            this._guardTimer = 0;
        }
    }

    _clear(notify) {
        this._clearGuardTimer();
        this._active = false;
        if (this._timeline) {
            if (this._timeline.is_playing())
                this._timeline.stop();
            this._timeline.disconnectObject(this);
            this._timeline.actor = null;
            this._timeline = null;
        }
        if (this._effect) {
            this._effect.release();
            this._actor?.remove_effect(this._effect);
            this._effect = null;
        }
        this._empty = null;
        this._lastEmptyRadius = -1;
        if (this._actor) {
            this._actor.disconnectObject(this);
            this._actor.destroy();
            this._actor = null;
        }
        this._from = null;
        this._getTarget = null;
        this._current = null;
        const cb = this._onEnd;
        this._onEnd = null;
        if (notify)
            cb?.();
    }

    hold() {
        if (this._active && this._timeline?.is_playing())
            this._timeline.stop();
    }

    cancel() {
        this._clear(true);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        St.Settings.get().disconnectObject(this);
        this._clear(false);
        this._pixbuf = null;
        this._lastLanded = null;
        this._pacer = null;
    }
}
