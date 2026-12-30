// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ImageMeltEffect, cropTo, textureFor} from './cover.js';
import {FlightSpring, FramePacer, clamp, guideFlightTarget} from './motionLogic.js';

const FPS = 60;
const SPRING_PARAMS = {
    open: {
        full: {stiffness: [360, 380, 340, 340], damping: 0.88, radiusStiffness: 350, radiusDamping: 0.88},
        calm: {stiffness: [760, 800, 720, 720], damping: 0.92, radiusStiffness: 740, radiusDamping: 0.92},
    },
    close: {
        full: {stiffness: [650, 720, 760, 760], damping: 0.90, radiusStiffness: 700, radiusDamping: 0.90},
        calm: {stiffness: [800, 860, 900, 900], damping: 0.95, radiusStiffness: 840, radiusDamping: 0.95},
    },
};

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
        this._spring = new FlightSpring();
        this._springParams = SPRING_PARAMS.open.full;
        this._active = false;
        this._direction = 'open';
        this._getTarget = null;
        this._getThumb = null;
        this._getLiquidBody = null;
        this._guidedTarget = {x: 0, y: 0, width: 1, height: 1, radius: 0};
        this._current = {x: 0, y: 0, width: 1, height: 1, radius: 0};
        this._hasCurrent = false;
        this._lastLanded = null;
        this._startUs = 0;
        this._durationMs = 560;
        this._gain = 1;
        this._light = false;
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
        return this._hasCurrent ? {...this._current} : null;
    }

    get lastLandedRect() {
        return this._lastLanded ? {...this._lastLanded} : null;
    }

    fly({
        from,
        getTarget,
        getThumb = null,
        getLiquidBody = null,
        direction = 'open',
        calm = false,
        pixbuf = null,
        texture = null,
        gain = 1,
        light = false,
        durationMs = 560,
        onEnd = null,
    }) {
        const activeCb = this._onEnd;
        if (this._destroyed || !St.Settings.get().enable_animations) {
            this.cancel();
            if (activeCb !== onEnd)
                onEnd?.();
            return false;
        }
        const wasActive = this._active;
        const start = wasActive && this._hasCurrent ? {...this._current} : _copyRect(from);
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

        const dirKey = direction === 'close' ? 'close' : 'open';
        this._direction = dirKey;
        this._springParams = SPRING_PARAMS[dirKey][calm ? 'calm' : 'full'];
        if (!wasActive)
            this._spring.start(start);

        const nowUs = GLib.get_monotonic_time();
        this._getTarget = getTarget;
        this._getThumb = getThumb;
        this._getLiquidBody = getLiquidBody;
        this._durationMs = Math.max(1, durationMs);
        this._startUs = nowUs;
        this._onEnd = onEnd;
        const nextLight = Boolean(light);
        if (nextLight !== this._light)
            this._lastEmptyRadius = -1;
        this._light = nextLight;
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
        if (!this._apply(this._spring.current)) {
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
        if (!this._timeline.is_playing())
            this._timeline.start();
        return true;
    }

    updateCover(pixbuf, gain = this._gain, texture = null) {
        if (this._destroyed)
            return;
        this._applyCover(pixbuf, gain, texture);
        if (this._active && this._hasCurrent)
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
                    const ref = this._safeTarget() ?? (this._hasCurrent ? this._current : this._spring.current);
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
            const ref = this._safeTarget() ?? (this._hasCurrent ? this._current : this._spring.current);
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

    _safeCall(fn) {
        try {
            const rect = fn?.();
            return _validRect(rect) ? rect : null;
        } catch (e) {
            return null;
        }
    }

    _safeTarget() {
        return this._safeCall(this._getTarget);
    }

    _applyCurrent() {
        if (!this._active)
            return;
        this._apply(this._spring.current);
    }

    _onFrame() {
        if (!this._active || this._destroyed)
            return;
        if (!St.Settings.get().enable_animations) {
            this.cancel();
            return;
        }
        const nowUs = GLib.get_monotonic_time();
        const dt = this._pacer.tick(nowUs);
        if (dt === 0)
            return;
        const to = this._safeTarget();
        if (!to) {
            this.cancel();
            return;
        }
        const timedOut = (nowUs - this._startUs) >= (this._durationMs + 250) * 1000;
        let stepTarget = to;
        if (this._direction === 'open' && this._getLiquidBody && this._getThumb) {
            const body = this._safeCall(this._getLiquidBody);
            const thumb = this._safeCall(this._getThumb);
            if (body && thumb)
                stepTarget = guideFlightTarget(to, thumb, body, this._guidedTarget);
        }
        this._spring.step(dt, stepTarget, this._springParams);
        if ((stepTarget === to && this._spring.isSettled(0.5, 8)) || timedOut) {
            this._spring.snapTo(to);
            if (!this._apply(this._spring.current)) {
                this.cancel();
                return;
            }
            this._lastLanded = {...to};
            this._clear(true);
            return;
        }
        if (!this._apply(this._spring.current))
            this.cancel();
    }

    _apply(rect) {
        if (!this._actor || !rect)
            return false;
        this._current.x = rect.x;
        this._current.y = rect.y;
        this._current.width = rect.width;
        this._current.height = rect.height;
        this._current.radius = rect.radius;
        this._hasCurrent = true;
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
                const colors = this._light
                    ? 'background-color: #e6ddd0; color: #5c4e47;'
                    : 'background-color: #262b36; color: #dfe2e8;';
                this._empty.style = `${colors} border-radius: ${ir}px;`;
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
        this._getTarget = null;
        this._getThumb = null;
        this._getLiquidBody = null;
        this._hasCurrent = false;
        const cb = this._onEnd;
        this._onEnd = null;
        if (notify)
            cb?.();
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
        this._spring = null;
        this._springParams = null;
        this._guidedTarget = null;
    }
}
