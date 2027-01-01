// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {Emitter, detachable} from './signals.js';

import {canActivateApp, resolveApp} from './appLaunchLogic.js';
import {HairlineIcon} from './hairlineIcon.js';
import {outputIconKind} from './mixerLogic.js';
import {ImageMeltEffect, cropTo, textureFor} from './cover.js';
import {DEFAULT_PALETTE, accentForTheme, radialPaletteForTheme} from './palette.js';
import {
    COVER_CLICK_SLOP, FramePacer, clamp, coverTilt, easeOutExpo,
    evaluateThrow, trackTextSlide,
} from './motionLogic.js';
import {PlayIcon} from './playIcon.js';
import {RadialVisual} from './radialVisual.js';
import {SeekBar} from './seekBar.js';
import {RING_DECLARATIONS, RING_FRAGMENT} from './shaders.js';
import {
    Throttle, classifyCardKey, controlMode, cssColor, formatTime,
    untilNextSecond,
} from './nowPlayingLogic.js';

const WIDTH = 440;
const PADDING = 18;
const GAP = 18;
const COVER = 148;
const LANDSCAPE = [184, 104];
const LANDSCAPE_RATIO = 1.5;
const TITLE_LINES = 3;
const SKIP_US = 10e6;
const DRAWER_MS = 220;
const CLOSE_MS = 220;
const ROW_STAGGER_MS = 28;
const VOLUME_INTERVAL_MS = 33;
const ICON_FALLBACK = 'audio-x-generic-symbolic';
// After the user scrolls the lyrics by hand, they stay where they are for this long.
const LYRICS_HOLD_US = 4e6;
const LYRICS_SCROLL_MS = 320;

const _animated = () => St.Settings.get().enable_animations;
const _scale = () => St.ThemeContext.get_for_stage(global.stage).scale_factor;
// Matches .hippocrene-queue-cover in stylesheet.css.
const QUEUE_COVER_SIZE = 32;
const QUEUE_COVER_RADIUS = 9;

function _volumeIcon(volume, muted) {
    if (muted || !volume)
        return 'audio-volume-muted-symbolic';
    if (volume < 0.34)
        return 'audio-volume-low-symbolic';
    if (volume < 0.67)
        return 'audio-volume-medium-symbolic';
    return 'audio-volume-high-symbolic';
}

function _gicon(appId, app = null) {
    const icon = app?.app_info?.get_icon?.() ?? app?.get_app_info?.()?.get_icon?.();
    if (icon)
        return icon;
    const id = typeof appId === 'string' ? appId.replace(/\.desktop$/, '') : '';
    if (id) {
        try {
            const info = Gio.DesktopAppInfo.new(`${id}.desktop`);
            if (info?.get_icon())
                return info.get_icon();
        } catch (e) {
            // An odd ID is not a reason to fail.
        }
    }
    return new Gio.ThemedIcon({name: ICON_FALLBACK});
}

// Text is shown in its own direction, whatever the interface language is.
function _direction(text) {
    return Pango.find_base_dir(text, -1) === Pango.Direction.RTL
        ? Clutter.TextDirection.RTL
        : Clutter.TextDirection.LTR;
}

function _centre(actor) {
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return [x + w / 2, y + h / 2];
}

function _makeSkewMatrix(tx, skewDeg, height) {
    const m = new Graphene.Matrix();
    const tan = Math.tan(skewDeg * Math.PI / 180);
    const txAdj = tx - tan * (height * 0.5);
    m.init_from_float([
        1, 0, 0, 0,
        tan, 1, 0, 0,
        0, 0, 1, 0,
        txAdj, 0, 0, 1,
    ]);
    return m;
}

function _box(props, children) {
    const box = new FlatBox(props);
    for (const child of children)
        box.add_child(child);
    return box;
}

// Non-overlapping row containers avoid Clutter offscreen FBOs during entrance
// opacity fades while animating every child smoothly.
const FlatBox = GObject.registerClass(
class HippocreneFlatBox extends St.BoxLayout {
    vfunc_has_overlaps() {
        return false;
    }
});

const FlatWidget = GObject.registerClass(
class HippocreneFlatWidget extends St.Widget {
    vfunc_has_overlaps() {
        return false;
    }
});

const FlatButton = GObject.registerClass(
class HippocreneFlatButton extends St.Button {
    vfunc_has_overlaps() {
        return false;
    }
});

// The queue scrolls, and a scrolled St box lays its rows out at their minimum
// height. Arabic and other scripts with tall lines need their natural height,
// or the second line is cut off.
const QueueRow = GObject.registerClass(
class HippocreneQueueRow extends FlatButton {
    vfunc_get_preferred_height(forWidth) {
        const [, natural] = super.vfunc_get_preferred_height(forWidth);
        return [natural, natural];
    }
});

// Lyrics scroll too, and a wrapped line needs its natural height for the same
// reason.
const LyricsRow = GObject.registerClass(
class HippocreneLyricsRow extends FlatButton {
    vfunc_get_preferred_height(forWidth) {
        const [, natural] = super.vfunc_get_preferred_height(forWidth);
        return [natural, natural];
    }
});

const LyricsLine = GObject.registerClass(
class HippocreneLyricsLine extends St.Label {
    vfunc_get_preferred_height(forWidth) {
        const [, natural] = super.vfunc_get_preferred_height(forWidth);
        return [natural, natural];
    }
});

const RING_UNIFORM_NAMES = [
    'u_size_x', 'u_size_y', 'u_radius', 'u_stroke',
    'u_r', 'u_g', 'u_b', 'u_opacity',
];

let _ringBasePipeline = null;
let _ringDummyTex = null;
let _ringUniformLocs = null;

function ensureRingPipeline() {
    if (_ringBasePipeline)
        return;
    const ctx = Clutter.get_default_backend().get_cogl_context();
    const tex = Cogl.Texture2D.new_from_data(ctx, 1, 1,
        Cogl.PixelFormat.RGBA_8888_PRE, 4, new Uint8Array([255, 255, 255, 255]));
    const base = Cogl.Pipeline.new(ctx);
    base.set_layer_texture(0, tex);
    base.set_blend('RGBA = ADD(SRC_COLOR, DST_COLOR*(1-SRC_COLOR[A]))');
    const fs = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, RING_DECLARATIONS, null);
    fs.set_replace(RING_FRAGMENT);
    base.add_snippet(fs);

    _ringUniformLocs = Object.create(null);
    for (const name of RING_UNIFORM_NAMES)
        _ringUniformLocs[name] = base.get_uniform_location(name);
    _ringDummyTex = tex;
    _ringBasePipeline = base;
}

const PlayRingEffect = GObject.registerClass(
class HippocrenePlayRingEffect extends Clutter.Effect {
    _init() {
        super._init();
        ensureRingPipeline();
        this._pipeline = _ringBasePipeline.copy();
        this._params = {
            width: 0,
            height: 0,
            radius: 22,
            stroke: 2,
            rgb: DEFAULT_PALETTE[0],
        };
    }

    _setScalar(name, value) {
        const loc = _ringUniformLocs[name];
        if (loc >= 0)
            this._pipeline.set_uniform_1f(loc, value);
    }

    setParams({width, height, radius, stroke, rgb}) {
        this._params.width = width;
        this._params.height = height;
        this._params.radius = radius;
        this._params.stroke = stroke;
        this._params.rgb = rgb ?? DEFAULT_PALETTE[0];
    }

    release() {
        this._pipeline = null;
        this._params = null;
    }

    vfunc_paint_node(node, _paintContext) {
        const actor = this.get_actor();
        if (!actor || !this._pipeline || !this._params)
            return;
        const alloc = actor.get_allocation_box();
        const width = alloc.get_width();
        const height = alloc.get_height();
        if (width <= 0 || height <= 0)
            return;
        const opacity = actor.get_paint_opacity() / 255;
        if (opacity <= 0)
            return;

        const rgb = this._params.rgb;
        this._setScalar('u_size_x', this._params.width > 0 ? this._params.width : width);
        this._setScalar('u_size_y', this._params.height > 0 ? this._params.height : height);
        this._setScalar('u_radius', this._params.radius);
        this._setScalar('u_stroke', this._params.stroke);
        this._setScalar('u_r', rgb[0]);
        this._setScalar('u_g', rgb[1]);
        this._setScalar('u_b', rgb[2]);
        this._setScalar('u_opacity', opacity);

        const pipelineNode = new Clutter.PipelineNode(this._pipeline);
        node.add_child(pipelineNode);
        const box = new Clutter.ActorBox();
        box.set_origin(0, 0);
        box.set_size(width, height);
        pipelineNode.add_texture_rectangle(box, 0, 0, 1, 1);
    }
});

function _set(actor, prop, value) {
    if (actor[prop] !== value)
        actor[prop] = value;
}

function _text(label, text, direction = false) {
    if (label.text !== text)
        label.text = text;
    if (direction) {
        const d = _direction(text);
        if (label.text_direction !== d)
            label.text_direction = d;
        const rtl = d === Clutter.TextDirection.RTL;
        // St.Label reapplies CSS text-align on style-changed (such as
        // _applyAccent updating the card root style), so keep the RTL
        // class in sync with line_alignment.
        if (typeof label.has_style_class_name === 'function') {
            if (rtl && !label.has_style_class_name('hippocrene-text-rtl'))
                label.add_style_class_name('hippocrene-text-rtl');
            else if (!rtl && label.has_style_class_name('hippocrene-text-rtl'))
                label.remove_style_class_name('hippocrene-text-rtl');
        }
        // The direction alone does not move the text to the right edge.
        const align = rtl
            ? Pango.Alignment.RIGHT : Pango.Alignment.LEFT;
        if (label.clutter_text.line_alignment !== align)
            label.clutter_text.line_alignment = align;
    }
}

// Writes the volume of several streams at most 30 times a second and always
// ends on the last value. An app that is muted is unmuted only when the
// slider moves up from zero, never by sliding down.
class VolumeWriter {
    constructor(mixer) {
        this._mixer = mixer;
        this._throttle = new Throttle(VOLUME_INTERVAL_MS);
        this._key = null;
        this._ids = [];
        this._timer = 0;
        this._destroyed = false;
    }

    set(key, ids, value) {
        if (this._destroyed || !Array.isArray(ids) || ids.length === 0 ||
            typeof value !== 'number' || !Number.isFinite(value))
            return;
        if (this._key !== null && this._key !== key)
            this.flush();
        const v = Math.min(Math.max(value, 0), 1);
        if (v > 0) {
            for (const s of this._mixer.streams) {
                if (ids.includes(s.id) && s.muted)
                    this._mixer.setMuted(s.id, false);
            }
        }
        const now = GLib.get_monotonic_time() / 1000;
        const send = this._throttle.offer(v, now);
        this._key = key;
        this._ids = ids;
        if (send !== null) {
            this._push(send);
            return;
        }
        this._armTimer(now);
    }

    _armTimer(now) {
        if (this._timer || this._destroyed)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(Math.ceil(this._throttle.remaining(now)), 1), () => {
                this._timer = 0;
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                const at = GLib.get_monotonic_time() / 1000;
                const due = this._throttle.take(at);
                if (due !== null)
                    this._push(due);
                else if (this._throttle.pending)
                    this._armTimer(at);
                return GLib.SOURCE_REMOVE;
            });
    }

    _push(value) {
        for (const id of this._ids)
            this._mixer.setVolume(id, value);
    }

    flush() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._destroyed)
            return;
        const value = this._throttle.flush(GLib.get_monotonic_time() / 1000);
        if (value !== null)
            this._push(value);
    }

    destroy() {
        this.flush();
        this._destroyed = true;
        this._ids = [];
        this._key = null;
        this._mixer = null;
    }
}

function _translateSpotifyStatus(msg) {
    switch (msg) {
    case 'Spotify is signed out.':
        return _('Spotify is signed out.');
    case 'Spotify rate limit active. Try again shortly.':
        return _('Spotify rate limit active. Try again shortly.');
    case 'Spotify session not found. Sign in in settings.':
        return _('Spotify session not found. Sign in in settings.');
    case 'Spotify session expired. Sign in again in settings.':
        return _('Spotify session expired. Sign in again in settings.');
    case 'Spotify permission denied. Check app access in settings.':
        return _('Spotify permission denied. Check app access in settings.');
    case 'Could not update liked state.':
        return _('Could not update liked state.');
    case 'Could not load Up next queue.':
        return _('Could not load Up next queue.');
    case 'Spotify service unavailable.':
        return _('Spotify service unavailable.');
    case 'Spotify response could not be read.':
        return _('Spotify response could not be read.');
    case 'Spotify response exceeded size limit.':
        return _('Spotify response exceeded size limit.');
    case 'Spotify request timed out.':
        return _('Spotify request timed out.');
    default:
        return msg;
    }
}

function _lyricsErrorText(code) {
    switch (code) {
    case 'busy':
        return _('Lyrics service is busy. Try again later.');
    case 'timeout':
        return _('Lyrics request timed out.');
    case 'too-large':
        return _('Lyrics response was too large.');
    case 'bad-json':
        return _('Lyrics response could not be read.');
    default:
        return _('Lyrics service unavailable.');
    }
}

export class Card extends Emitter {
    constructor({model, sources, mixer, spotify = null, HeartIcon = null, makeCover,
        appSystem = null}) {
        super();
        this._model = model;
        this._sources = sources;
        this._mixer = mixer;
        this._appSystem = appSystem ?? Shell.AppSystem.get_default();
        this._resolvedApp = null;
        this._spotify = null;
        this._HeartIcon = HeartIcon;
        this._spotifyLink = null;
        this._mixerLink = null;
        this._barDetachables = [];
        this._destroyed = false;
        this._shown = false;
        this._calm = false;
        this._light = false;
        this._accent = '';
        this._accentRgb = DEFAULT_PALETTE[0];
        this._landscape = false;
        this._height = -1;
        this._trackSig = '';
        this._textSig = '';
        this._textSlide = null;
        this._tickId = 0;
        this._open = false;
        this._drawerToken = 0;
        this._outputOpen = false;
        this._outputDrawerToken = 0;
        this._queueOpen = false;
        this._queueAnimating = false;
        this._queueDrawerToken = 0;
        // Cover slots of the rows on show, by image URL, so a cover that
        // arrives fills its rows without rebuilding the list.
        this._queueSlots = new Map();
        this._queueTextures = new WeakMap();
        this._queueRows = [];
        this._queueRendered = null;
        // Lyrics: the client and the drawer are built only once a client is set.
        this._lyrics = null;
        this._lineIndexAt = null;
        this._lyricSeekUs = null;
        this._lyricsLink = null;
        this._lyricsOpen = false;
        this._lyricsAnimating = false;
        this._lyricsDrawerToken = 0;
        this._lyricsTimer = 0;
        this._lyricsLines = [];
        this._lyricsRows = [];
        this._lyricsLineCanClick = [];
        this._lyricsCurrent = -1;
        this._lyricsRendered = null;
        this._lyricsOffsets = null;
        this._lyricsHoldUntil = 0;
        this._lyricsPending = false;
        this._lyricsAdj = null;
        this._lyricsToggle = null;
        this._lyricsIcon = null;
        this._lyricsChevron = null;
        this._lyricsScroll = null;
        this._lyricsBox = null;
        this._lyricsDrawer = null;
        this._burstSig = '';
        this._rows = new Map();
        this._outputRows = new Map();
        this._links = [];
        this._syncing = false;
        this._dirty = true;
        this._coverDirty = false;
        this._coverPress = null;
        this._coverDrag = null;
        this._coverGrab = null;
        this._rowWriter = new VolumeWriter(mixer);

        this._build(makeCover);

        const onModel = detachable(this, '_onModel');
        const onCover = detachable(this, '_onCover');
        const onSeeked = detachable(this, '_clockUpdate');
        const onSources = detachable(this, '_onSources');
        const onMixer = detachable(this, '_onMixer');
        this._links = [
            [model, model.connect('changed', onModel), onModel],
            [model, model.connect('cover-changed', onCover), onCover],
            [model, model.connect('seeked', onSeeked), onSeeked],
            [sources, sources.connect('changed', onSources), onSources],
            [mixer, mixer.connect('changed', onMixer), onMixer],
        ];
        St.Settings.get().connectObject('notify::enable-animations', () => {
            if (!_animated()) {
                this._resetCoverTransform(false);
                this._hidePlayRing();
                this._finishTextSlide();
                this._stopLikeBurst();
            }
            this._clockUpdate();
        }, this);
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'notify::scale-factor', () => this._rescale(), this);
        this._onCover(true);
        this._sync(false);
        this.setSpotify(spotify, HeartIcon);
    }

    get actor() {
        return this._root;
    }

    get isStream() {
        return controlMode(this._model?.entry, this._model?.can) === 'stream';
    }

    get coverActor() {
        return this._cover?.actor ?? null;
    }

    get coverTexture() {
        return this._coverDirty ? null : (this._cover?.texture ?? null);
    }

    get entranceActors() {
        return [
            this._info, this._timeline, this._controls, this._outputRow,
            this._footerRow, this._spotifyStatus, this._outputDrawer,
            this._drawer, this._queueDrawer, this._lyricsDrawer,
        ].filter(Boolean);
    }

    coverRect() {
        if (this._destroyed || !this._coverBin?.mapped)
            return null;
        const [x, y] = this._coverBin.get_transformed_position();
        const [width, height] = this._coverBin.get_transformed_size();
        if (!Number.isFinite(x) || !Number.isFinite(y) || !(width > 0) || !(height > 0))
            return null;
        return {
            x,
            y,
            width,
            height,
            radius: Math.round(16 * _scale()),
        };
    }

    setEnergy(live, values) {
        this._radial?.setEnergy(live, values);
    }

    handleKeyEvent(event) {
        if (this._destroyed || !this._shown || !this._model || !event)
            return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type !== Clutter.EventType.KEY_PRESS && type !== Clutter.EventType.KEY_RELEASE)
            return Clutter.EVENT_PROPAGATE;
        const modMask = Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.META_MASK;
        const hasModifier = Boolean((event.get_state?.() ?? 0) & modMask);
        const can = this._model.can;
        const action = classifyCardKey({
            symbol: event.get_key_symbol(),
            hasModifier,
            canPlay: Boolean(can?.play),
            canPause: Boolean(can?.pause),
            playing: Boolean(this._model.playing),
        });
        if (action === 'propagate')
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.KEY_PRESS && action === 'toggle-play')
            this._onPlay();
        return Clutter.EVENT_STOP;
    }

    // ----------------------------------------------------------------- build

    _button(iconName, name, onClick) {
        const button = new St.Button({
            style_class: 'hippocrene-button hippocrene-quiet',
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_name: name,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: iconName, style_class: 'hippocrene-icon'}),
        });
        button.connect('clicked', onClick);
        return button;
    }

    _skipButton(iconName, name, seconds, onClick) {
        const button = this._button(iconName, name, onClick);
        button.child = _box({y_align: Clutter.ActorAlign.CENTER}, [
            new St.Icon({icon_name: iconName, style_class: 'hippocrene-icon'}),
            new St.Label({text: `${seconds}`, style_class: 'hippocrene-skip-label',
                y_align: Clutter.ActorAlign.CENTER}),
        ]);
        return button;
    }

    _slider(extraClass, name, onDrag) {
        const slider = new Slider(0);
        slider.add_style_class_name('hippocrene-slider');
        slider.add_style_class_name(extraClass);
        slider.accessible_name = name;
        slider.x_expand = false;
        slider.y_align = Clutter.ActorAlign.CENTER;
        slider.dragging = false;
        slider.connect('drag-begin', () => {
            slider.dragging = true;
        });
        slider.connect('drag-end', () => {
            slider.dragging = false;
            onDrag?.();
        });
        return slider;
    }

    _build(makeCover) {
        const s = _scale();
        this._root = new St.BoxLayout({
            style_class: 'hippocrene-card',
            vertical: true,
            reactive: false,
        });
        this._root.set_width(Math.round(WIDTH * s));
        this._root.connect('destroy', () => {
            this._destroyed = true;
        });

        // Head
        this._cover = makeCover({size: Math.round(COVER * s), radius: Math.round(16 * s)});
        this._radial = null;
        this._coverTilt = new FlatWidget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: false,
            y_expand: false,
        });
        this._coverTilt.set_pivot_point(0.5, 0.5);
        this._coverTilt.add_child(this._cover.actor);
        this._coverBin = new St.Bin({
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
            child: this._coverTilt,
        });
        this._coverBin.connectObject(
            'button-press-event', (_a, event) => this._onCoverPress(event),
            'motion-event', (_a, event) => this._onCoverMotion(event),
            'button-release-event', (_a, event) => this._onCoverRelease(event),
            'touch-event', (_a, event) => this._onCoverTouch(event),
            'key-press-event', (_a, event) => this._onCoverKey(event),
            'leave-event', () => {
                this._coverPress = null;
                if (!this._coverDrag)
                    this._resetCoverTransform(true);
                return Clutter.EVENT_PROPAGATE;
            }, this);
        this._head = new FlatBox({style_class: 'hippocrene-head'});
        this._info = new FlatBox({
            style_class: 'hippocrene-info',
            vertical: true,
            clip_to_allocation: false,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appIcon = new St.Icon({
            style_class: 'hippocrene-app-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appName = new St.Label({
            style_class: 'hippocrene-app-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appName.clutter_text.single_line_mode = true;
        this._appLink = new St.Button({
            style_class: 'hippocrene-app-link',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appLink.connect('clicked', () => this.activateApp());
        this._appRow = _box({style_class: 'hippocrene-app'},
            [this._appIcon, this._appName, this._appLink]);
        this._title = new St.Label({
            style_class: 'hippocrene-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        const t = this._title.clutter_text;
        t.line_wrap = true;
        t.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        t.ellipsize = Pango.EllipsizeMode.END;
        this._subtitle = new St.Label({
            style_class: 'hippocrene-subtitle',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._subtitle.clutter_text.single_line_mode = true;
        this._subtitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._heartIcon = null;
        this._like = null;
        this._sparkLayer = null;
        this._likeSparks = null;
        this._likeWrap = null;
        this._burstPacer = null;
        this._burstTimeline = null;

        this._info.add_child(this._appRow);
        this._info.add_child(this._title);
        this._info.add_child(this._subtitle);
        this._head.add_child(this._coverBin);
        this._head.add_child(this._info);

        // Timeline
        this._seekFractionFn = detachable(this, '_seekFraction', 0);
        this._bar = new SeekBar({
            fraction: this._seekFractionFn,
            scale: _scale,
        });
        this._elapsed = new St.Label({
            style_class: 'hippocrene-time',
            text: formatTime(0),
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        this._total = new St.Label({
            style_class: 'hippocrene-time',
            text: formatTime(0),
            x_align: Clutter.ActorAlign.END,
        });
        this._timeline = _box({style_class: 'hippocrene-timeline', vertical: true},
            [this._bar.actor, _box({}, [this._elapsed, this._total])]);
        const onSeekReq = detachable(this, '_onBarSeekRequested');
        const onStepReq = detachable(this, '_onBarStepRequested');
        const onDragUpd = detachable(this, '_onBarDragUpdated');
        const onDragEnd = detachable(this, '_clockUpdate');
        this._barDetachables.push(onSeekReq, onStepReq, onDragUpd, onDragEnd);
        this._bar.connect('seek-requested', onSeekReq);
        this._bar.connect('step-requested', onStepReq);
        this._bar.connect('drag-updated', onDragUpd);
        this._bar.connect('drag-ended', onDragEnd);

        // Controls: three columns. Each is aligned inside the whole row, so the
        // middle one is centred whatever the widths on either side.
        this._shuffle = this._button('media-playlist-shuffle-symbolic', _('Shuffle'),
            () => this._model.toggleShuffle());
        this._shuffle.accessible_role = Atk.Role.TOGGLE_BUTTON;
        this._repeat = this._button('media-playlist-repeat-symbolic', _('Repeat'),
            () => this._model.cycleLoop());
        this._repeat.accessible_role = Atk.Role.TOGGLE_BUTTON;
        this._left = _box({
            style_class: 'hippocrene-group',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        }, [this._shuffle, this._repeat]);

        this._prev = this._button('media-skip-backward-symbolic', _('Previous'),
            b => this._skip(b, () => this._model.previous()));
        this._back = this._skipButton('media-seek-backward-symbolic',
            _('Back 10 seconds'), 10, b => this._skip(b, () => this._model.seekBy(-SKIP_US)));
        this._playIcon = new PlayIcon({size: Math.round(26 * s), playing: false});
        this._play = new St.Button({
            style_class: 'hippocrene-play',
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_name: _('Play'),
            y_align: Clutter.ActorAlign.CENTER,
            child: this._playIcon.actor,
        });
        this._play.set_pivot_point(0.5, 0.5);
        this._play.connect('clicked', () => this._onPlay());
        this._play.connect('notify::pressed', () => this._spring());
        this._playRing = null;
        this._playRingEffect = null;
        this._playRingPacer = null;
        this._playRingTimeline = null;
        this._forward = this._skipButton('media-seek-forward-symbolic',
            _('Forward 10 seconds'), 10, b => this._skip(b, () => this._model.seekBy(SKIP_US)));
        this._next = this._button('media-skip-forward-symbolic', _('Next'),
            b => this._skip(b, () => this._model.next()));
        this._middle = _box({
            style_class: 'hippocrene-group',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }, [this._prev, this._back, this._play, this._forward, this._next]);

        this._mute = this._button('audio-volume-high-symbolic', _('Mute'),
            () => this._model.toggleMute());
        this._volume = this._slider('hippocrene-volume', _('Volume'), () => this._syncVolume());
        this._volume.connect('notify::value', () => this._onVolume(this._volume));
        this._right = _box({
            style_class: 'hippocrene-group',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        }, [this._mute, this._volume]);

        // A source with no media controls is just a mute button and a slider
        // across the whole row.
        this._streamMute = this._button('audio-volume-high-symbolic', _('Mute'),
            () => this._model.toggleMute());
        this._streamVolume = this._slider('hippocrene-volume-wide', _('Volume'),
            () => this._syncVolume());
        this._streamVolume.x_expand = true;
        this._streamVolume.connect('notify::value', () => this._onVolume(this._streamVolume));
        this._streamRow = _box({style_class: 'hippocrene-group', x_expand: true},
            [this._streamMute, this._streamVolume]);

        this._controls = new FlatWidget({
            style_class: 'hippocrene-controls',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
        });
        for (const part of [this._left, this._middle, this._right, this._streamRow])
            this._controls.add_child(part);
        this._streamRow.x_align = Clutter.ActorAlign.FILL;

        // Compact audio output device chip + collapsible picker
        this._outputIcon = new HairlineIcon({
            kind: 'speaker',
            size: 15,
            style_class: 'hippocrene-output-icon',
        });
        this._outputLabel = new St.Label({
            style_class: 'hippocrene-output-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._outputLabel.clutter_text.single_line_mode = true;
        this._outputLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._outputChevron = new HairlineIcon({
            kind: 'chevron',
            size: 13,
            style_class: 'hippocrene-output-chevron',
        });
        this._outputButton = new FlatButton({
            style_class: 'hippocrene-output',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            accessible_name: _('Audio output'),
            child: _box({style_class: 'hippocrene-output-content', y_align: Clutter.ActorAlign.CENTER},
                [this._outputIcon, this._outputLabel, this._outputChevron]),
        });
        this._outputButton.connect('clicked', () => {
            if (this._outputOpen)
                this._closeOutputDrawer(true);
            else
                this._openOutputDrawer(true);
        });
        this._outputRow = _box({
            style_class: 'hippocrene-output-row',
            x_expand: true,
            visible: false,
        }, [this._outputButton]);

        this._outputDrawerBox = new FlatBox({
            style_class: 'hippocrene-drawer',
            vertical: true,
        });
        this._outputDrawer = new FlatWidget({
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            visible: false,
            x_expand: true,
        });
        this._outputDrawer.add_child(this._outputDrawerBox);
        this._outputDrawerBox.x_expand = true;

        this._outputSection = new FlatBox({vertical: true, x_expand: true, visible: false});
        this._outputSection.add_child(this._outputRow);
        this._outputSection.add_child(this._outputDrawer);

        // Footer (Spotify Like / Queue widgets are built lazily only once signed in)
        this._queueLabel = null;
        this._queueIcon = null;
        this._queueChevron = null;
        this._queueToggle = null;
        this._spotifyStatus = null;
        this._queueBox = null;
        this._queueScroll = null;
        this._queueDrawer = null;

        this._footerLabel = new St.Label({
            style_class: 'hippocrene-footer-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._chevron = new HairlineIcon({
            kind: 'chevron',
            size: 14,
            style_class: 'hippocrene-pill-chevron',
        });
        this._footer = new FlatButton({
            style_class: 'hippocrene-footer',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.START,
            visible: false,
            child: _box({style: 'spacing: 8px;'}, [this._footerLabel, this._chevron]),
        });
        this._footer.connect('clicked', () => {
            if (this._open)
                this._closeDrawer(true);
            else
                this._openDrawer(true);
        });
        this._footerRow = _box({
            style_class: 'hippocrene-foot',
            x_expand: true,
            visible: false,
        }, [this._footer]);

        this._drawerBox = new FlatBox({
            style_class: 'hippocrene-drawer',
            vertical: true,
        });
        this._drawer = new FlatWidget({
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            visible: false,
            x_expand: true,
        });
        this._drawer.add_child(this._drawerBox);
        this._drawerBox.x_expand = true;

        this._footerSection = new FlatBox({vertical: true, x_expand: true, visible: false});
        this._footerSection.add_child(this._footerRow);
        this._footerSection.add_child(this._drawer);

        for (const part of [this._head, this._timeline, this._controls,
            this._outputSection, this._footerSection])
            this._root.add_child(part);

        this._textSlidePacer = null;
        this._textSlideTimeline = null;

        this._root.connectObject(
            'captured-event', (_a, event) => this.handleKeyEvent(event),
            'notify::mapped', () => {
                if (!this._root.mapped)
                    this._finishTextSlide();
                this._fitTitle();
                this._clockUpdate();
                this._emitResized();
            }, this);
    }

    _rescale() {
        if (this._destroyed)
            return;
        const s = _scale();
        const radialSize = Math.round(COVER * s);
        this._root.set_width(Math.round(WIDTH * s));
        this._cover.setSize?.(...this._coverSize(s));
        this._radial?.setSize(radialSize, radialSize);
        this._playIcon?.setSize(Math.round(26 * s));
        this._heartIcon?.setSize(Math.round(20 * s));
        this._outputIcon?.setLogicalSize(15, s);
        this._outputChevron?.setLogicalSize(13, s);
        this._queueIcon?.setLogicalSize(16, s);
        this._queueChevron?.setLogicalSize(14, s);
        this._lyricsIcon?.setLogicalSize(16, s);
        this._lyricsChevron?.setLogicalSize(14, s);
        this._chevron?.setLogicalSize(14, s);
        for (const row of this._outputRows.values()) {
            row.icon?.setLogicalSize?.(18, s);
            row.check?.setLogicalSize?.(15, s);
        }
        for (const row of this._rows.values())
            row.check?.setLogicalSize?.(15, s);
        this._fitTitle();
        this._emitResized();
    }

    _coverSize(s = _scale()) {
        const [w, h] = this._landscape ? LANDSCAPE : [COVER, COVER];
        return [Math.round(w * s), Math.round(h * s)];
    }

    // ----------------------------------------------------------------- state

    setShown(shown) {
        shown = shown === true;
        if (this._destroyed || shown === this._shown)
            return;
        this._shown = shown;
        if (!shown) {
            this._spotify?.cancelQueueJump?.(false);
            this._stopTick();
            this._bar.setShown(false);
            this._playIcon?.setShown(false);
            this._hidePlayRing();
            this._stopLikeBurst();
            this._finishTextSlide();
            this._radial?.setPlaying(false);
            this._radial?.setShown(false);
            this._cover.setPlaying(false);
            this._endDrags();
            this._resetCoverTransform(false);
            this._closeDrawer(false);
            this._closeOutputDrawer(false);
            this._closeQueueDrawer(false);
            this._closeLyricsDrawer(false);
            this._rowWriter.flush();
            return;
        }
        this._dirty = false;
        if (this._coverDirty)
            this._onCover(true);
        this._sync(false);
        this._syncSpotify();
        this._bar.setShown(true);
        this._playIcon?.setShown(true);
        this._radial?.setShown(true);
        this._radial?.setPlaying(this._model.playing);
        this._cover.setPlaying(this._model.playing);
        this._model.refreshPosition();
        this._clockUpdate();
    }

    setCalm(calm) {
        if (this._destroyed)
            return;
        if (this._calm !== (calm === true)) {
            this._calm = calm === true;
            this._resetCoverTransform(true);
        }
        this._bar.setCalm(this._calm);
        this._radial?.setCalm(this._calm);
    }

    setLight(light) {
        if (this._destroyed)
            return;
        const next = Boolean(light);
        if (next === this._light)
            return;
        this._light = next;
        if (next)
            this._root?.add_style_class_name('hippocrene-light');
        else
            this._root?.remove_style_class_name('hippocrene-light');
        this._bar?.setLight(next);
        this._cover?.setLight?.(next);
        this._radial?.setLight(next);
        this._accent = '';
        this._applyAccent();
        this._heartIcon?.actor?.queue_repaint();
    }

    _canTilt() {
        return !this._destroyed && this._shown &&
            controlMode(this._model.entry, this._model.can) !== 'stream';
    }

    _canThrow() {
        const can = this._model?.can;
        return !this._destroyed && this._shown && !!can &&
            (can.next || can.previous) &&
            controlMode(this._model.entry, can) === 'full';
    }

    _onCoverPress(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY ||
            !this._canThrow() || this._coverDrag)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        this._coverPress = {
            x,
            y,
            timeUs: GLib.get_monotonic_time(),
            sequence: null,
        };
        return Clutter.EVENT_PROPAGATE;
    }

    _onCoverMotion(event) {
        const [x, y] = event.get_coords();
        if (this._coverDrag && !this._coverDrag.sequence) {
            this._updateCoverDrag(x);
            return Clutter.EVENT_STOP;
        }
        const press = this._coverPress;
        if (press && !press.sequence) {
            if (!(event.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                this._coverPress = null;
                this._applyHoverTilt(x, y);
                return Clutter.EVENT_PROPAGATE;
            }
            const dx = x - press.x;
            const dy = y - press.y;
            const slop = COVER_CLICK_SLOP * _scale();
            if (Math.abs(dy) >= slop && Math.abs(dy) > Math.abs(dx)) {
                this._coverPress = null;
                return Clutter.EVENT_PROPAGATE;
            }
            if (Math.abs(dx) >= slop && Math.abs(dx) >= Math.abs(dy)) {
                this._beginCoverDrag(press, x, null);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }
        this._applyHoverTilt(x, y);
        return Clutter.EVENT_PROPAGATE;
    }

    _onCoverRelease(event) {
        if (this._coverDrag && !this._coverDrag.sequence) {
            const [x] = event.get_coords();
            this._endCoverDrag(true, x);
            return Clutter.EVENT_STOP;
        }
        this._coverPress = null;
        return Clutter.EVENT_PROPAGATE;
    }

    _onCoverKey(event) {
        if (this._coverDrag && event.get_key_symbol() === Clutter.KEY_Escape) {
            this._endCoverDrag(false);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onCoverTouch(event) {
        const type = event.type();
        const sequence = event.get_event_sequence?.() ?? null;
        const slot = sequence?.get_slot?.();
        const [x, y] = event.get_coords();
        if (type === Clutter.EventType.TOUCH_BEGIN) {
            if (this._canThrow() && !this._coverDrag && !this._coverPress) {
                this._coverPress = {
                    x,
                    y,
                    timeUs: GLib.get_monotonic_time(),
                    sequence,
                };
            }
            return Clutter.EVENT_PROPAGATE;
        }
        if (this._coverDrag) {
            const dragSlot = this._coverDrag.sequence?.get_slot?.();
            if (!this._coverDrag.sequence || slot !== dragSlot)
                return Clutter.EVENT_PROPAGATE;
            if (type === Clutter.EventType.TOUCH_UPDATE)
                this._updateCoverDrag(x);
            else if (type === Clutter.EventType.TOUCH_END)
                this._endCoverDrag(true, x);
            else if (type === Clutter.EventType.TOUCH_CANCEL)
                this._endCoverDrag(false);
            return Clutter.EVENT_STOP;
        }
        const press = this._coverPress;
        if (!press || !press.sequence || slot !== press.sequence.get_slot?.())
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.TOUCH_UPDATE) {
            const dx = x - press.x;
            const dy = y - press.y;
            const slop = COVER_CLICK_SLOP * _scale();
            if (Math.abs(dy) >= slop && Math.abs(dy) > Math.abs(dx))
                this._coverPress = null;
            else if (Math.abs(dx) >= slop && Math.abs(dx) >= Math.abs(dy)) {
                this._beginCoverDrag(press, x, sequence);
                return Clutter.EVENT_STOP;
            }
        } else if (type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL) {
            this._coverPress = null;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _beginCoverDrag(press, x, sequence) {
        if (!this._canThrow() || !this._coverBin) {
            this._coverPress = null;
            return false;
        }
        const grab = global.stage.grab(this._coverBin);
        if (!grab) {
            this._coverPress = null;
            return false;
        }
        this._coverGrab = grab;
        grab.connectObject('notify::revoked', () => {
            if (this._coverGrab?.revoked)
                this._endCoverDrag(false);
        }, this);
        this._coverPress = null;
        this._coverDrag = {
            startX: press.x,
            lastX: press.x,
            lastUs: press.timeUs,
            dx: 0,
            velocity: 0,
            sequence,
        };
        this._updateCoverDrag(x);
        return true;
    }

    _updateCoverDrag(x) {
        const d = this._coverDrag;
        if (!d || !Number.isFinite(x))
            return;
        const nowUs = GLib.get_monotonic_time();
        const dtS = (nowUs - d.lastUs) / 1e6;
        if (dtS > 0.001) {
            const inst = (x - d.lastX) / dtS;
            d.velocity = d.velocity === 0 ? inst : d.velocity * 0.5 + inst * 0.5;
        }
        d.dx = x - d.startX;
        d.lastX = x;
        d.lastUs = nowUs;
        if (!this._coverTilt)
            return;
        this._coverTilt.remove_all_transitions();
        if (!_animated())
            return;
        const can = this._model?.can;
        const resist = ((d.dx < 0 && !can?.next) || (d.dx > 0 && !can?.previous)) ? 0.2 : 1;
        const factor = this._calm ? 0.45 : 1;
        const s = _scale();
        this._coverTilt.set({
            translation_x: clamp(d.dx * 0.6 * resist, -120 * s, 120 * s) * factor,
            rotation_angle_z: clamp(d.dx * 0.06 * resist, -14, 14) * factor,
            rotation_angle_y: clamp(d.dx * 0.25 * resist, -35, 35) * factor,
            rotation_angle_x: 0,
            scale_x: 1,
            scale_y: 1,
        });
    }

    _endCoverDrag(commit, x = null) {
        this._coverPress = null;
        const d = this._coverDrag;
        if (!d)
            return;
        this._coverDrag = null;
        if (commit && typeof x === 'number' && Number.isFinite(x))
            d.dx = x - d.startX;
        const grab = this._coverGrab;
        this._coverGrab = null;
        if (grab) {
            grab.disconnectObject(this);
            grab.dismiss();
        }
        if (!this._destroyed && this._shown && _animated() && this._coverTilt) {
            this._coverTilt.remove_all_transitions();
            this._coverTilt.ease({
                translation_x: 0,
                rotation_angle_x: 0,
                rotation_angle_y: 0,
                rotation_angle_z: 0,
                scale_x: 1,
                scale_y: 1,
                duration: this._calm ? 380 : 620,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        } else {
            this._resetCoverTransform(false);
        }
        if (commit && !this._destroyed && this._coverBin) {
            const dir = evaluateThrow({
                dx: d.dx,
                velocity: d.velocity,
                scale: _scale(),
                canNext: this._model.can.next,
                canPrevious: this._model.can.previous,
            });
            if (dir !== 0) {
                this._spotify?.cancelQueueJump?.();
                const [cx, cy] = _centre(this._coverBin);
                this.emit('ripple', cx, cy, 1);
                if (dir > 0)
                    this._model.next();
                else
                    this._model.previous();
            }
        }
    }

    _resetCoverTransform(animate = false) {
        if (!this._coverTilt)
            return;
        this._coverTilt.remove_all_transitions();
        if (animate && !this._destroyed && this._shown && _animated()) {
            this._coverTilt.ease({
                translation_x: 0,
                rotation_angle_x: 0,
                rotation_angle_y: 0,
                rotation_angle_z: 0,
                scale_x: 1,
                scale_y: 1,
                duration: 420,
                mode: Clutter.AnimationMode.EASE_OUT_EXPO,
            });
            return;
        }
        this._coverTilt.set({
            translation_x: 0,
            rotation_angle_x: 0,
            rotation_angle_y: 0,
            rotation_angle_z: 0,
            scale_x: 1,
            scale_y: 1,
        });
    }

    _applyHoverTilt(stageX, stageY) {
        if (!this._canTilt() || !_animated() || !this._coverBin || !this._coverTilt)
            return;
        const [ok, x, y] = this._coverBin.transform_stage_point(stageX, stageY);
        const [w, h] = this._coverBin.get_size();
        if (!ok || !(w > 0) || !(h > 0))
            return;
        const {rotX, rotY, scale} = coverTilt(x / w - 0.5, y / h - 0.5, this._calm);
        this._coverTilt.remove_all_transitions();
        this._coverTilt.set({
            rotation_angle_x: rotX,
            rotation_angle_y: rotY,
            rotation_angle_z: 0,
            scale_x: scale,
            scale_y: scale,
        });
    }

    _endDrags() {
        this._bar.cancelDrag();
        this._endCoverDrag(false);
        for (const slider of [this._volume, this._streamVolume,
            ...[...this._rows.values()].map(r => r.slider)]) {
            if (slider?.dragging)
                slider._endDragging?.();
        }
    }

    _onModel() {
        if (this._destroyed)
            return;
        if (!this._shown) {
            this._dirty = true;
            return;
        }
        this._sync(true);
    }

    _onSources() {
        if (this._destroyed)
            return;
        if (!this._shown) {
            this._dirty = true;
            return;
        }
        this._syncFooter();
        if (this._open)
            this._syncRows();
        this._emitResized();
    }

    _onMixer() {
        if (this._destroyed)
            return;
        if (!this._shown) {
            this._dirty = true;
            return;
        }
        this._syncOutput();
        if (this._outputOpen)
            this._syncOutputRows();
        this._emitResized();
    }

    _onSpotify() {
        if (this._destroyed)
            return;
        if (!this._shown) {
            this._dirty = true;
            return;
        }
        this._syncSpotify();
    }

    _onCover(first = false) {
        if (this._destroyed)
            return;
        const isFirst = first === true;
        if (!isFirst && !this._shown) {
            this._coverDirty = true;
            return;
        }
        this._coverDirty = false;
        const cover = this._model.cover;
        const w = cover?.pixbuf?.get_width?.() ?? 0;
        const h = cover?.pixbuf?.get_height?.() ?? 0;
        const landscape = h > 0 && w / h >= LANDSCAPE_RATIO;
        if (landscape !== this._landscape || isFirst) {
            this._landscape = landscape;
            this._cover.setSize?.(...this._coverSize());
        }
        this._cover.show(cover?.pixbuf ?? null, isFirst ? 1 : this._model.direction);
        this._applyAccent();
        this._fitTitle();
        this._emitResized();
    }

    _applyAccent() {
        const palette = this._model.cover?.palette ?? DEFAULT_PALETTE;
        const rgb = accentForTheme(palette, this._light);
        const colour = cssColor(rgb);
        this._accentRgb = rgb;
        this._radial?.setPalette(radialPaletteForTheme(palette, this._light));
        this._heartIcon?.setColor(rgb);
        if (colour === this._accent)
            return;
        this._accent = colour;
        this._root.style = `color: ${colour};`;
        this._play.style = `background-color: ${colour};`;
    }

    _resolvePlayerApp() {
        const entry = this._model?.entry;
        if (!entry)
            return null;
        return resolveApp(this._appSystem, {
            desktopEntry: this._model.player?.desktopEntry ?? '',
            appId: entry.appId ?? '',
            busName: entry.playerId ?? '',
            identity: entry.name ?? '',
        });
    }

    /** Opens or focuses the active media app, preferring `Shell.App.activate()`. */
    activateApp() {
        if (this._destroyed || !this._model)
            return false;
        const app = this._resolvePlayerApp() ?? this._resolvedApp;
        if (app) {
            try {
                app.activate();
                this.emit('activated');
                return true;
            } catch (e) {
                // Fall back to MPRIS Raise only if activating the desktop app fails.
            }
        }
        if (this._model.can?.raise) {
            this._model.raise();
            this.emit('activated');
            return true;
        }
        return false;
    }

    _sync(allowSlide = false) {
        if (this._destroyed)
            return;
        const model = this._model;
        const can = model.can;
        const entry = model.entry;
        const mode = controlMode(entry, can);
        const lengthKnown = model.lengthUs > 0 && mode !== 'stream';

        // Head
        const name = entry?.name ?? '';
        const app = entry ? this._resolvePlayerApp() : null;
        this._resolvedApp = app;
        _text(this._appName, name);
        this._appLink.label = name;
        this._appLink.accessible_name = name ? _('Open %s').format(name) : '';
        const link = name !== '' && canActivateApp(app, can.raise);
        _set(this._appLink, 'visible', link);
        _set(this._appName, 'visible', !link);
        const iconKey = `${entry?.appId ?? ''}\u0000${app?.get_id?.() ?? ''}`;
        if (iconKey !== this._iconId || !this._appIcon.gicon) {
            this._iconId = iconKey;
            this._appIcon.gicon = _gicon(entry?.appId, app);
        }
        _text(this._title, model.title, true);
        _text(this._subtitle, model.subtitle, true);
        _set(this._subtitle, 'visible', model.subtitle !== '');
        this._fitTitle();

        const textSig = entry ? `${entry.key}\u0000${model.title}\u0000${model.subtitle}` : '';
        if (textSig !== this._textSig) {
            const hadTrack = this._textSig !== '';
            this._textSig = textSig;
            if (allowSlide && !this._spotify?.queueJumping && hadTrack && textSig !== '' &&
                this._shown && this._root.mapped && _animated())
                this._startTextSlide(model.direction);
            else if (this._textSlide)
                this._finishTextSlide();
        }

        // A different track must not complete a drag that began on another one.
        const sig = `${entry?.key ?? ''}\u0000${model.title}\u0000${model.lengthUs}`;
        if (sig !== this._trackSig) {
            this._trackSig = sig;
            this._bar.cancelDrag();
            this._endCoverDrag(false);
            this._stopLikeBurst();
        }
        if (!this._canThrow() && this._coverDrag)
            this._endCoverDrag(false);

        // Timeline
        _set(this._timeline, 'visible', lengthKnown);
        this._bar.setSeekable(can.seek);
        this._bar.setPlaying(model.playing);
        _text(this._total, formatTime(model.lengthUs));

        // Controls
        const media = mode !== 'stream';
        if (!media) {
            this._resetCoverTransform(false);
            this._ensureRadial();
        }
        if (this._cover?.actor)
            _set(this._cover.actor, 'visible', media);
        this._radial?.setActive(!media);
        this._radial?.setIcon(this._appIcon.gicon);
        this._radial?.setPalette(radialPaletteForTheme(model.cover?.palette ?? DEFAULT_PALETTE, this._light));
        this._radial?.setPlaying(model.playing && this._shown);
        const skips = mode === 'full';
        const jumps = mode === 'seek';
        const hasVolume = model.volume !== null;
        _set(this._streamRow, 'visible', !media && hasVolume);
        _set(this._left, 'visible', media && (can.shuffle || can.loop));
        _set(this._shuffle, 'visible', media && can.shuffle);
        _set(this._repeat, 'visible', media && can.loop);
        _set(this._middle, 'visible', media);
        _set(this._prev, 'visible', skips && can.previous);
        _set(this._next, 'visible', skips && can.next);
        _set(this._back, 'visible', jumps);
        _set(this._forward, 'visible', jumps);
        _set(this._right, 'visible', media && hasVolume);
        _set(this._controls, 'visible', media || hasVolume);
        this._syncToggles();
        this._syncPlay();
        this._syncVolume();
        this._applyAccent();

        this._syncOutput();
        this._syncLyricsTrack();
        if (this._lyricsOpen)
            this._syncLyricsSeekable();
        this._syncFooter();
        if (this._open)
            this._syncRows();
        if (this._outputOpen)
            this._syncOutputRows();
        if (this._queueOpen)
            this._syncQueueRowStates();
        this._syncSpotify();
        this._cover.setPlaying(model.playing && this._shown);
        this._clockUpdate();
        this._emitResized();
    }

    _seekFraction() {
        const length = this._model?.lengthUs ?? 0;
        return length > 0 ? this._model.position() / length : 0;
    }

    _onBarSeekRequested(_bar, fraction) {
        if (this._destroyed || !this._model)
            return;
        this._spotify?.cancelQueueJump?.();
        this._model.seekTo(fraction * this._model.lengthUs);
        this._bar.refresh();
        this._clockUpdate();
        const [x, y] = this._bar.handlePosition();
        this.emit('ripple', x, y, 1);
    }

    _onBarStepRequested(_bar, seconds) {
        if (!this._destroyed) {
            this._spotify?.cancelQueueJump?.();
            this._model?.seekBy(seconds * 1e6);
        }
    }

    _onBarDragUpdated(_bar, fraction) {
        if (!this._destroyed && this._elapsed)
            _text(this._elapsed, formatTime(fraction * this._model.lengthUs));
    }

    _syncToggles() {
        const model = this._model;
        this._toggle(this._shuffle, model.shuffle === true);
        const loop = model.loop;
        this._toggle(this._repeat, loop === 'Track' || loop === 'Playlist');
        const icon = loop === 'Track'
            ? 'media-playlist-repeat-song-symbolic'
            : 'media-playlist-repeat-symbolic';
        if (this._repeat.child.icon_name !== icon)
            this._repeat.child.icon_name = icon;
        const name = loop === 'Track' ? _('Repeat one')
            : loop === 'Playlist' ? _('Repeat all') : _('Repeat off');
        _set(this._repeat, 'accessible_name', name);
    }

    _toggle(button, on) {
        if (button.checked === on)
            return;
        button.checked = on;
        // Without a colour of its own the button inherits the accent.
        if (on) {
            button.remove_style_class_name('hippocrene-quiet');
            button.add_accessible_state(Atk.StateType.CHECKED);
        } else {
            button.add_style_class_name('hippocrene-quiet');
            button.remove_accessible_state(Atk.StateType.CHECKED);
        }
    }

    _syncPlay() {
        const playing = this._model.playing;
        this._playIcon?.setPlaying(playing);
        _set(this._play, 'accessible_name', playing ? _('Pause') : _('Play'));
        if (playing)
            this._play.add_style_class_name('hippocrene-play-playing');
        else
            this._play.remove_style_class_name('hippocrene-play-playing');
        const can = this._model.can;
        this._play.reactive = playing ? can.pause : can.play;
        this._play.can_focus = this._play.reactive;
        this._play.opacity = this._play.reactive ? 255 : 110;
    }

    _syncVolume() {
        const model = this._model;
        const volume = model.volume;
        const muted = model.muted;
        const icon = _volumeIcon(volume, muted);
        const name = muted ? _('Unmute') : _('Mute');
        for (const button of [this._mute, this._streamMute]) {
            if (button.child.icon_name !== icon)
                button.child.icon_name = icon;
            _set(button, 'accessible_name', name);
        }
        this._syncing = true;
        for (const slider of [this._volume, this._streamVolume]) {
            if (volume !== null && !slider.dragging && slider.value !== volume)
                slider.value = volume;
        }
        this._syncing = false;
    }

    _onVolume(slider) {
        if (this._syncing || this._destroyed)
            return;
        this._model.setVolume(slider.value);
    }

    _onPlay() {
        this._spotify?.cancelQueueJump?.();
        const starting = !this._model.playing;
        this._model.togglePlay();
        this._pulsePlayRing(starting);
        const [x, y] = _centre(this._play);
        this.emit('ripple', x, y, starting ? 1 : 0.55);
    }

    _ensureRadial() {
        if (this._radial || this._destroyed || !this._coverTilt)
            return;
        this._radial = new RadialVisual({size: Math.round(COVER * _scale())});
        this._coverTilt.add_child(this._radial.actor);
        this._radial.setLight(this._light);
        this._radial.setCalm(this._calm);
        this._radial.setShown(this._shown);
    }

    _ensurePlayRing() {
        if (this._playRingTimeline || this._destroyed || !this._controls || !this._root)
            return;
        this._playRing = new FlatWidget({
            reactive: false,
            can_focus: false,
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._playRing.set_pivot_point(0.5, 0.5);
        this._playRingEffect = new PlayRingEffect();
        this._playRing.add_effect(this._playRingEffect);
        this._controls.insert_child_at_index(this._playRing, 0);
        this._playRingPacer = new FramePacer(60);
        this._playRingTimeline = new Clutter.Timeline({
            actor: this._root,
            duration: 1000,
            repeat_count: -1,
        });
        this._playRingTimeline.connectObject('new-frame', () => this._onPlayRingFrame(), this);
    }

    _pulsePlayRing(starting) {
        if (this._destroyed || !this._shown || !_animated())
            return;
        this._ensurePlayRing();
        if (!this._playRing || !this._playRingEffect || !this._playRingTimeline)
            return;
        const s = _scale();
        const sz = Math.round(58 * s);
        this._playRing.set_size(sz, sz);
        this._playRingStartUs = GLib.get_monotonic_time();
        this._playRingMaxScale = this._calm ? 1.38 : 1.7;
        this._playRingRadius = (starting ? 22 : 31) * s;
        this._playRingRgb = accentForTheme(this._model.cover?.palette ?? DEFAULT_PALETTE, this._light);
        this._playRing.set({visible: true, opacity: 230, scale_x: 1, scale_y: 1});
        this._playRingEffect.setParams({
            width: sz,
            height: sz,
            radius: this._playRingRadius,
            stroke: 2 * s,
            rgb: this._playRingRgb,
        });
        this._playRing.queue_redraw();
        this._playRingPacer.reset();
        this._playRingPacer.tick(this._playRingStartUs);
        if (!this._playRingTimeline.is_playing())
            this._playRingTimeline.start();
    }

    _onPlayRingFrame() {
        if (this._destroyed || !this._playRing || !this._playRingEffect)
            return;
        const nowUs = GLib.get_monotonic_time();
        if (this._playRingPacer.tick(nowUs) === 0)
            return;
        const t = clamp((nowUs - this._playRingStartUs) / 620_000, 0, 1);
        if (t >= 1 || !this._shown || !_animated()) {
            this._hidePlayRing();
            return;
        }
        const e = easeOutExpo(t);
        const sc = 1 + (this._playRingMaxScale - 1) * e;
        this._playRing.set({
            scale_x: sc,
            scale_y: sc,
            opacity: Math.round(230 * (1 - e)),
        });
        this._playRingEffect.setParams({
            width: this._playRing.width,
            height: this._playRing.height,
            radius: this._playRingRadius,
            stroke: (2 * _scale()) / sc,
            rgb: this._playRingRgb,
        });
        this._playRing.queue_redraw();
    }

    _hidePlayRing() {
        if (this._playRingTimeline?.is_playing())
            this._playRingTimeline.stop();
        if (this._playRing)
            this._playRing.set({visible: false, scale_x: 1, scale_y: 1, opacity: 0});
    }

    _skip(button, action) {
        this._spotify?.cancelQueueJump?.();
        action();
        const [x, y] = _centre(button);
        this.emit('ripple', x, y, 0.8);
    }

    // The press shrinks the button and the release overshoots slightly, which
    // reads as a spring. `ease` shortens it to nothing when animations are off.
    _spring() {
        const pressed = this._play.pressed;
        this._play.remove_all_transitions();
        if (pressed) {
            this._play.ease({
                scale_x: 0.9,
                scale_y: 0.9,
                duration: 90,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._play.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 360,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }
    }

    // --------------------------------------------------------------- the text

    _infoWidth() {
        const [w] = this._coverSize();
        return Math.round((WIDTH - 2 * PADDING - GAP) * _scale()) - w;
    }

    // A wrapping label is given only the height of one line when its parent
    // measures it without a width, and Clutter cannot limit a label to some
    // lines. So the height is set here: all the lines, or three of them with
    // the rest cut off by the ellipsis.
    _fitTitle() {
        // Theme-dependent sizes cannot be measured before the card has a stage.
        if (this._destroyed || !this._root.get_stage())
            return;
        const title = this._title;
        const key = `${title.text}\u0000${this._infoWidth()}`;
        if (key === this._fitKey)
            return;
        this._fitKey = key;
        title.set_height(-1);
        const [oneLine, natural] = title.get_preferred_height(this._infoWidth());
        title.set_height(Math.ceil(Math.min(natural, oneLine * TITLE_LINES)));
    }

    _ensureTextSlideTimeline() {
        if (this._textSlideTimeline || this._destroyed || !this._root)
            return;
        this._textSlidePacer = new FramePacer(60);
        this._textSlideTimeline = new Clutter.Timeline({
            actor: this._root,
            duration: 1000,
            repeat_count: -1,
        });
        this._textSlideTimeline.connectObject('new-frame', () => this._onTextSlideFrame(), this);
    }

    _startTextSlide(direction) {
        this._finishTextSlide(true);
        if (this._destroyed || !this._shown || !_animated())
            return;
        this._ensureTextSlideTimeline();
        if (!this._textSlideTimeline)
            return;
        const actors = [this._appRow, this._title, this._subtitle];
        const s = _scale();
        const items = [];
        for (let i = 0; i < actors.length; i++) {
            const actor = actors[i];
            if (!actor || !actor.visible)
                continue;
            const effect = new Shell.BlurEffect({
                mode: Shell.BlurMode.ACTOR,
                brightness: 1,
                radius: Math.max(1, Math.round(10 * s * (this._calm ? 0.45 : 1))),
            });
            actor.add_effect_with_name('hippocrene-text-blur', effect);
            items.push({actor, index: i, effect});
        }
        if (items.length === 0)
            return;
        const nowUs = GLib.get_monotonic_time();
        this._textSlide = {
            startUs: nowUs,
            direction: direction < 0 ? -1 : 1,
            items,
        };
        if (this._info)
            this._info.clip_to_allocation = true;
        this._applyTextSlide(0);
        this._textSlidePacer.reset();
        this._textSlidePacer.tick(nowUs);
        if (!this._textSlideTimeline.is_playing())
            this._textSlideTimeline.start();
    }

    _onTextSlideFrame() {
        if (this._destroyed || !this._textSlide)
            return;
        const nowUs = GLib.get_monotonic_time();
        if (this._textSlidePacer.tick(nowUs) === 0)
            return;
        if (!this._shown || !this._root?.mapped || !_animated()) {
            this._finishTextSlide(true);
            return;
        }
        this._applyTextSlide((nowUs - this._textSlide.startUs) / 1000);
    }

    _applyTextSlide(elapsedMs) {
        const slide = this._textSlide;
        if (!slide)
            return;
        const s = _scale();
        let allDone = true;
        for (const item of slide.items) {
            const st = trackTextSlide(elapsedMs, item.index, slide.direction, this._calm, s);
            if (st.done) {
                if (item.effect) {
                    item.actor.remove_effect(item.effect);
                    item.effect = null;
                }
                item.actor.set_transform(null);
                item.actor.opacity = 255;
            } else {
                allDone = false;
                item.actor.opacity = st.opacity;
                const h = item.actor.height > 0 ? item.actor.height : 24 * s;
                item.actor.set_transform(_makeSkewMatrix(st.tx, st.skewDeg, h));
                if (item.effect) {
                    if (st.blurRadius < 0.25) {
                        item.actor.remove_effect(item.effect);
                        item.effect = null;
                    } else {
                        item.effect.radius = st.blurRadius;
                    }
                }
            }
        }
        if (allDone)
            this._finishTextSlide(true);
    }

    _finishTextSlide(clearActors = true) {
        if (this._textSlideTimeline?.is_playing())
            this._textSlideTimeline.stop();
        const slide = this._textSlide;
        if (this._info)
            this._info.clip_to_allocation = false;
        if (!slide)
            return;
        this._textSlide = null;
        for (const item of slide.items) {
            if (clearActors && item.actor) {
                if (item.effect) {
                    item.actor.remove_effect(item.effect);
                    item.effect = null;
                }
                item.actor.set_transform(null);
                item.actor.opacity = 255;
            } else {
                item.effect = null;
            }
        }
    }

    // ------------------------------------------------------------------ clock

    _stopTick() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    // The label changes once a second, on the second. Nothing is scheduled
    // unless the card is shown and the position is moving.
    _clockUpdate() {
        if (this._destroyed)
            return;
        this._stopTick();
        this._lyricsSchedule();
        if (!this._shown)
            return;
        const model = this._model;
        const position = model.position();
        if (!this._bar.dragging)
            _text(this._elapsed, formatTime(position));
        this._bar.refresh();
        this._bar.setText(_('Playback position'),
            _('%s of %s').format(formatTime(position), formatTime(model.lengthUs)));
        if (!model.playing || model.lengthUs <= 0 || position >= model.lengthUs)
            return;
        const wait = Math.ceil(untilNextSecond(position, model.rate) / 1000) + 2;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._tickId = 0;
            this._clockUpdate();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ----------------------------------------------------------------- footer

    _syncFooter() {
        const count = this._sources.entries.length;
        const showApps = count >= 2;
        const showQueue = Boolean(this._spotify?.available) && !this.isStream;
        const showLyrics = this._lyricsAvailable();
        // The app switcher takes the whole row only when it is alone.
        const alone = showApps && !showQueue && !showLyrics;
        _set(this._footer, 'visible', showApps);
        _set(this._footer, 'x_expand', alone);
        _set(this._footer, 'x_align', alone ? Clutter.ActorAlign.START : Clutter.ActorAlign.FILL);
        if (this._queueToggle)
            _set(this._queueToggle, 'visible', showQueue);
        if (this._lyricsToggle)
            _set(this._lyricsToggle, 'visible', showLyrics);
        _set(this._footerRow, 'visible', showApps || showQueue || showLyrics);
        _set(this._footerSection, 'visible',
            showApps || showQueue || showLyrics || Boolean(this._spotifyStatus?.visible));
        const label = ngettext('%d app', '%d apps', count).format(count);
        _text(this._footerLabel, label);
        _set(this._footer, 'accessible_name', label);
        if (!showApps && this._open)
            this._closeDrawer(true);
        if (!showQueue && this._queueOpen)
            this._closeQueueDrawer(false);
        if (!showLyrics && this._lyricsOpen)
            this._closeLyricsDrawer(false);
    }

    // ---------------------------------------------------------------- Spotify

    setSpotify(spotify, HeartIconClass = null) {
        if (this._destroyed)
            return;
        this._unlinkSpotify();
        this._spotify = spotify ?? null;
        if (HeartIconClass)
            this._HeartIcon = HeartIconClass;
        if (this._spotify) {
            const onSpotify = detachable(this, '_onSpotify');
            const onCover = detachable(this, '_onQueueCover');
            this._spotifyLink = [this._spotify, [
                [this._spotify.connect('changed', onSpotify), onSpotify],
                [this._spotify.connect('queue-cover', onCover), onCover],
            ]];
        }
        this._syncSpotify();
    }

    _unlinkSpotify() {
        this._queueRows = [];
        this._queueRendered = null;
        if (!this._spotifyLink)
            return;
        const [spotify, links] = this._spotifyLink;
        this._spotifyLink = null;
        for (const [id, fn] of links) {
            fn.detach();
            spotify.disconnect(id);
        }
    }

    _ensureSpotifyUi() {
        if (this._likeWrap || this._destroyed || !this._root || !this._HeartIcon)
            return;
        const s = _scale();
        this._heartIcon = new this._HeartIcon({size: Math.round(20 * s), liked: false});
        this._like = new FlatButton({
            style_class: 'hippocrene-button hippocrene-like hippocrene-quiet',
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_role: Atk.Role.TOGGLE_BUTTON,
            accessible_name: _('Like this track'),
            y_align: Clutter.ActorAlign.CENTER,
            child: this._heartIcon.actor,
        });
        this._like.connect('clicked', () => this._onLike());
        this._sparkLayer = new FlatWidget({
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            can_focus: false,
            clip_to_allocation: false,
        });
        this._likeSparks = [];
        for (let i = 0; i < 8; i++) {
            const spark = new FlatWidget({
                style_class: 'hippocrene-spark',
                reactive: false,
                visible: false,
            });
            this._sparkLayer.add_child(spark);
            this._likeSparks.push(spark);
        }
        this._likeWrap = new FlatWidget({
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.START,
            clip_to_allocation: false,
            visible: false,
        });
        this._likeWrap.add_child(this._like);
        this._likeWrap.add_child(this._sparkLayer);
        this._info.add_child(this._likeWrap);

        this._burstPacer = new FramePacer(60);
        this._burstTimeline = new Clutter.Timeline({
            actor: this._root,
            duration: 1000,
            repeat_count: -1,
        });
        this._burstTimeline.connectObject('new-frame', () => this._onBurstFrame(), this);

        this._queueLabel = new St.Label({
            style_class: 'hippocrene-footer-label',
            text: _('Up next'),
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        this._queueLabel.clutter_text.single_line_mode = true;
        this._queueLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._queueIcon = new HairlineIcon({
            kind: 'queue',
            size: 16,
            style_class: 'hippocrene-pill-icon',
        });
        this._queueChevron = new HairlineIcon({
            kind: 'chevron',
            size: 14,
            style_class: 'hippocrene-pill-chevron',
        });
        this._queueToggle = new FlatButton({
            style_class: 'hippocrene-footer hippocrene-queue-toggle',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            accessible_name: _('Up next'),
            visible: false,
            child: _box({style: 'spacing: 8px;', x_expand: true}, [
                this._queueIcon,
                this._queueLabel,
                this._queueChevron,
            ]),
        });
        this._queueToggle.connect('clicked', () => {
            if (this._queueOpen)
                this._closeQueueDrawer(true);
            else
                this._openQueueDrawer(true);
        });
        this._footerRow.insert_child_at_index(this._queueToggle, 0);

        this._spotifyStatus = new St.Label({
            style_class: 'hippocrene-spotify-status',
            visible: false,
        });
        this._spotifyStatus.clutter_text.line_wrap = true;
        this._spotifyStatus.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const footIndex = this._footerSection.get_children().indexOf(this._footerRow);
        this._footerSection.insert_child_at_index(this._spotifyStatus, footIndex + 1);

        this._queueBox = new FlatBox({
            style_class: 'hippocrene-queue-list',
            vertical: true,
            x_expand: true,
        });
        this._queueScroll = new St.ScrollView({
            style_class: 'hippocrene-queue-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this._queueScroll.set_child(this._queueBox);
        this._queueDrawer = new FlatWidget({
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            visible: false,
            x_expand: true,
        });
        this._queueDrawer.add_child(this._queueScroll);
        this._footerSection.add_child(this._queueDrawer);
    }

    _onLike() {
        if (this._destroyed || !this._spotify?.available)
            return;
        this._spotify.toggleLike();
    }

    _syncSpotify() {
        if (this._destroyed)
            return;
        const sp = this._spotify;
        const available = Boolean(sp?.available) && !this.isStream;
        if (!available && !this._likeWrap) {
            this._syncFooter();
            this._emitResized();
            return;
        }
        if (available)
            this._ensureSpotifyUi();
        if (!this._likeWrap)
            return;

        _set(this._likeWrap, 'visible', available);
        const liked = Boolean(available && sp.liked === true);
        this._heartIcon?.setLiked(liked);
        this._heartIcon?.setColor(accentForTheme(this._model.cover?.palette ?? DEFAULT_PALETTE, this._light));
        this._toggle(this._like, liked);
        _set(this._like, 'accessible_name',
            liked ? _('Remove from liked songs') : _('Like this track'));

        const statusText = available && !this._queueOpen && sp.statusMessage
            ? _translateSpotifyStatus(sp.statusMessage) : '';
        _text(this._spotifyStatus, statusText, true);
        _set(this._spotifyStatus, 'visible', statusText !== '');
        this._syncFooter();

        const burstSig = available && sp.burst ? `${sp.track?.id ?? ''}` : '';
        if (burstSig && burstSig !== this._burstSig) {
            this._burstSig = burstSig;
            this._triggerLikeBurst();
        } else if (!burstSig) {
            this._burstSig = '';
            if (!available)
                this._stopLikeBurst();
        }

        if (!available && this._queueOpen)
            this._closeQueueDrawer(false);
        else if (this._queueOpen && this._shown)
            this._syncQueueRows();
        this._emitResized();
    }

    _triggerLikeBurst() {
        if (this._destroyed || !this._shown || !this._like?.mapped ||
            !this._burstTimeline || !_animated())
            return;
        const [cx, cy] = _centre(this._like);
        this.emit('ripple', cx, cy, 1);

        const icon = this._heartIcon?.actor;
        if (icon) {
            icon.remove_all_transitions();
            icon.set({scale_x: 0.45, scale_y: 0.45});
            icon.ease({
                scale_x: 1,
                scale_y: 1,
                duration: this._calm ? 240 : 380,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }

        const s = _scale();
        const [bw, bh] = this._like.get_size();
        const ox = Math.max(bw, 34 * s) / 2;
        const oy = Math.max(bh, 34 * s) / 2;
        const dotSize = Math.max(4, Math.round(6 * s));
        const colour = cssColor(accentForTheme(this._model.cover?.palette ?? DEFAULT_PALETTE, this._light));
        const count = this._likeSparks?.length ?? 0;
        const factor = this._calm ? 0.6 : 1;
        const specs = [];
        for (let i = 0; i < count; i++) {
            const spark = this._likeSparks[i];
            const angle = (i / count) * Math.PI * 2;
            const dist = (i % 2 ? 28 : 20) * s * factor;
            spark.remove_all_transitions();
            spark.style = `background-color: ${colour}; border-radius: ${Math.ceil(dotSize / 2)}px;`;
            spark.set_size(dotSize, dotSize);
            spark.set_pivot_point(0.5, 0.5);
            spark.set_position(ox - dotSize / 2, oy - dotSize / 2);
            spark.set({
                visible: true,
                opacity: 255,
                translation_x: 0,
                translation_y: 0,
                scale_x: 1,
                scale_y: 1,
            });
            specs.push({spark, dx: Math.cos(angle) * dist, dy: Math.sin(angle) * dist});
        }
        this._burstState = {
            startUs: GLib.get_monotonic_time(),
            durUs: (this._calm ? 360 : 540) * 1000,
            specs,
        };
        this._burstPacer.reset();
        this._burstPacer.tick(this._burstState.startUs);
        if (!this._burstTimeline.is_playing())
            this._burstTimeline.start();
    }

    _onBurstFrame() {
        if (this._destroyed || !this._burstState) {
            this._stopLikeBurst();
            return;
        }
        const nowUs = GLib.get_monotonic_time();
        if (this._burstPacer.tick(nowUs) === 0)
            return;
        if (!this._shown || !this._root?.mapped || !_animated()) {
            this._stopLikeBurst();
            return;
        }
        const t = clamp((nowUs - this._burstState.startUs) / this._burstState.durUs, 0, 1);
        if (t >= 1) {
            this._stopLikeBurst();
            return;
        }
        const move = 1 - Math.pow(1 - t, 3);
        const sc = 1 - 0.65 * move;
        const opacity = Math.round(255 * Math.pow(1 - t, 1.35));
        for (const {spark, dx, dy} of this._burstState.specs) {
            spark.set({
                translation_x: dx * move,
                translation_y: dy * move,
                opacity,
                scale_x: sc,
                scale_y: sc,
            });
        }
    }

    _stopLikeBurst() {
        this._burstToken++;
        this._burstState = null;
        if (this._burstTimeline?.is_playing())
            this._burstTimeline.stop();
        if (this._heartIcon?.actor) {
            this._heartIcon.actor.remove_all_transitions();
            this._heartIcon.actor.set({scale_x: 1, scale_y: 1});
        }
        for (const spark of this._likeSparks ?? []) {
            spark.remove_all_transitions();
            spark.set({visible: false, opacity: 0, translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1});
        }
    }

    _openQueueDrawer(animate) {
        if (this._queueOpen || this._destroyed || !this._shown || !this._spotify?.available)
            return;
        if (this._open)
            this._closeDrawer(false);
        if (this._outputOpen)
            this._closeOutputDrawer(false);
        if (this._lyricsOpen)
            this._closeLyricsDrawer(false);
        this._queueOpen = true;
        ++this._queueDrawerToken;
        this._queueToggle.add_style_class_name('hippocrene-pill-open');
        this._queueChevron.setExpanded(true, animate, DRAWER_MS);
        this._queueToggle.add_accessible_state(Atk.StateType.EXPANDED);
        this._spotify.setQueueOpen(true);
        _set(this._spotifyStatus, 'visible', false);
        this._queueDrawer.remove_all_transitions();
        this._queueDrawer.show();
        this._syncQueueRows();
        const target = this._queueDrawerTargetHeight();
        const animated = animate && _animated();
        if (!animated) {
            this._queueAnimating = false;
            this._queueDrawer.set_height(-1);
            this._emitResized();
            return;
        }
        this._queueOpenDoneFn ??= detachable(this, '_onQueueOpened');
        this._queueAnimating = true;
        this._queueDrawer.set_height(0);
        this._queueDrawer.disconnectObject(this);
        this._queueDrawer.connectObject('notify::height', () => this._emitResized(), this);
        this._queueDrawer.ease({
            height: target,
            duration: DRAWER_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUART,
            onComplete: this._queueOpenDoneFn,
        });
    }

    _queueDrawerTargetHeight() {
        const innerW = this._root.width - 2 * Math.round(PADDING * _scale());
        const [, pref] = this._queueScroll.get_preferred_height(innerW);
        return Math.max(0, Math.ceil(pref));
    }

    _closeQueueDrawer(animate) {
        if (this._destroyed || (!this._queueOpen && !this._queueDrawer?.visible))
            return;
        this._queueOpen = false;
        this._queueAnimating = false;
        const token = ++this._queueDrawerToken;
        this._spotify?.setQueueOpen(false);
        this._queueToggle.remove_style_class_name('hippocrene-pill-open');
        this._queueChevron.setExpanded(false, animate, CLOSE_MS);
        this._queueToggle.remove_accessible_state(Atk.StateType.EXPANDED);
        this._queueCloseDoneFn ??= detachable(this, '_onQueueClosed');
        this._queueDrawer.remove_all_transitions();
        if (animate && _animated() && this._shown) {
            this._queueDrawer.set_height(this._queueDrawer.height);
            this._queueDrawer.disconnectObject(this);
            this._queueDrawer.connectObject('notify::height', () => this._emitResized(), this);
            this._queueDrawer.ease({
                height: 0,
                duration: CLOSE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                onComplete: this._queueCloseDoneFn,
            });
            return;
        }
        this._finishQueueClose(token);
    }

    _onQueueOpened() {
        if (!this._queueOpen || this._destroyed)
            return;
        this._queueAnimating = false;
        this._queueDrawer.set_height(-1);
        this._emitResized();
    }

    _onQueueClosed() {
        if (!this._queueOpen && !this._destroyed)
            this._finishQueueClose(this._queueDrawerToken);
    }

    _finishQueueClose(token) {
        if (token !== this._queueDrawerToken || this._destroyed)
            return;
        this._queueAnimating = false;
        this._queueDrawer.disconnectObject(this);
        this._queueDrawer.hide();
        this._queueDrawer.set_height(-1);
        this._queueBox.destroy_all_children();
        this._queueSlots.clear();
        this._queueRows = [];
        this._queueRendered = null;
        this._emitResized();
    }

    _syncQueueRows() {
        if (!this._queueOpen || this._destroyed)
            return;
        const sp = this._spotify;
        const items = sp?.queue ?? [];
        const loading = Boolean(sp?.queueLoading);
        const waiting = Boolean(sp?.queueWaiting);
        const status = sp?.statusMessage ?? '';
        const done = this._queueRendered;
        if (done && done.items === items && done.loading === loading &&
            done.waiting === waiting && done.status === status) {
            this._syncQueueRowStates();
            return;
        }
        const box = this._queueBox;
        box.destroy_all_children();
        this._queueSlots.clear();
        this._queueRows = [];
        this._queueRendered = {items, loading, waiting, status};
        if (loading && items.length === 0) {
            box.add_child(new St.Label({
                style_class: 'hippocrene-queue-empty',
                text: _('Loading queue…'),
                x_expand: true,
            }));
        } else if (items.length > 0) {
            const canNext = Boolean(this._model?.can?.next && sp?.available);
            items.forEach((item, i) => {
                const cover = this._queueCoverSlot(item, i);
                const lines = [[item.title, 'hippocrene-queue-title'], [item.subtitle, 'hippocrene-queue-sub']]
                    .filter(([text]) => text)
                    .map(([text, style]) => {
                        const label = new St.Label({style_class: style, x_expand: true,
                            x_align: Clutter.ActorAlign.FILL, text});
                        label.clutter_text.single_line_mode = true;
                        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                        // The theme sets the alignment, so right-to-left text
                        // asks it for the right edge.
                        if (_direction(text) === Clutter.TextDirection.RTL)
                            label.add_style_class_name('hippocrene-text-rtl');
                        return label;
                    });
                const col = _box({vertical: true, x_expand: true, clip_to_allocation: true}, lines);
                const content = _box({
                    style_class: 'hippocrene-queue-row-content',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                }, [cover, col]);
                const row = new QueueRow({
                    style_class: 'hippocrene-queue-row',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                    reactive: canNext,
                    can_focus: canNext,
                    track_hover: canNext,
                    accessible_name: item.subtitle ? `${item.title} — ${item.subtitle}` : item.title,
                    child: content,
                });
                row.connect('clicked', () => this._onQueueRowClicked(i, row));
                box.add_child(row);
                this._queueRows.push(row);
                // A new child takes its parent's direction, so this comes last.
                for (const label of lines)
                    _text(label, label.text, true);
            });
            this._syncQueueRowStates();
        } else {
            let text = _('Queue is empty');
            if (status)
                text = _translateSpotifyStatus(status);
            else if (waiting)
                text = _('Spotify hasn’t shared this queue yet');
            box.add_child(new St.Label({
                style_class: 'hippocrene-queue-empty',
                text,
                x_expand: true,
            }));
        }

        if (this._queueAnimating && _animated()) {
            const target = this._queueDrawerTargetHeight();
            this._queueDrawer.remove_transition('height');
            this._queueDrawer.ease({
                height: target,
                duration: DRAWER_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                onComplete: this._queueOpenDoneFn,
            });
        } else {
            this._queueAnimating = false;
            this._queueDrawer.set_height(-1);
        }
        this._emitResized();
    }

    _syncQueueRowStates() {
        const canNext = Boolean(this._model?.can?.next && this._spotify?.available);
        const target = this._spotify?.queueJumpIndex ?? -1;
        for (let i = 0; i < this._queueRows.length; i++) {
            const row = this._queueRows[i];
            _set(row, 'reactive', canNext);
            _set(row, 'can_focus', canNext);
            _set(row, 'track_hover', canNext);
            if (i === target)
                row.add_style_class_name('hippocrene-queue-row-target');
            else
                row.remove_style_class_name('hippocrene-queue-row-target');
        }
    }

    _onQueueRowClicked(index, row) {
        if (this._destroyed || !this._shown || !this._queueOpen ||
            !this._model?.can?.next || !this._spotify?.available)
            return;
        const [x, y] = _centre(row);
        this.emit('ripple', x, y, 0.8);
        this._spotify.jumpToQueueIndex?.(index, () => {
            if (this._destroyed || !this._shown || !this._model?.can?.next)
                return false;
            this._model.next();
            return true;
        });
    }

    // A rounded square with the row's number, which the cover replaces once it
    // has loaded.
    _queueCoverSlot(item, index) {
        const slot = new St.Bin({
            style_class: 'hippocrene-queue-cover',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Label({
                style_class: 'hippocrene-queue-index',
                text: `${index + 1}`,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        if (!item.image)
            return slot;
        const pixbuf = this._spotify?.queueCover?.(item.image);
        if (pixbuf) {
            this._fillQueueCover(slot, pixbuf, false);
        } else {
            const slots = this._queueSlots.get(item.image);
            if (slots)
                slots.push(slot);
            else
                this._queueSlots.set(item.image, [slot]);
        }
        return slot;
    }

    _onQueueCover(_spotify, url) {
        const slots = this._queueSlots.get(url);
        if (this._destroyed || !slots)
            return;
        this._queueSlots.delete(url);
        const pixbuf = this._spotify?.queueCover?.(url);
        if (!pixbuf)
            return;
        for (const slot of slots)
            this._fillQueueCover(slot, pixbuf, this._shown);
    }

    _fillQueueCover(slot, pixbuf, fade) {
        let texture = this._queueTextures.get(pixbuf);
        try {
            if (!texture) {
                texture = textureFor(cropTo(pixbuf, 1));
                this._queueTextures.set(pixbuf, texture);
            }
        } catch (_e) {
            return;
        }
        // The slot's CSS size is in logical pixels; the shader works in
        // physical ones.
        const s = _scale();
        const image = new St.Widget({x_expand: true, y_expand: true});
        const effect = new ImageMeltEffect(texture);
        effect.setParams({
            width: QUEUE_COVER_SIZE * s,
            height: QUEUE_COVER_SIZE * s,
            radius: QUEUE_COVER_RADIUS * s,
            progress: 1,
            direction: 1,
            incoming: 1,
            gain: 1,
        });
        image.add_effect(effect);
        slot.get_child()?.destroy();
        slot.set_child(image);
        if (fade && _animated()) {
            image.opacity = 0;
            image.ease({opacity: 255, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    // ----------------------------------------------------------------- lyrics

    /**
     * Gives the card the lyrics client, or null to remove everything lyrics
     * built. `lineIndexAt` comes with the client so this file never imports the
     * lyrics modules, which stay unloaded while lyrics are off.
     */
    setLyrics(client, lineIndexAt = null, lyricSeekUs = null) {
        if (this._destroyed)
            return;
        client = client && lineIndexAt ? client : null;
        const seekFn = client && typeof lyricSeekUs === 'function' ? lyricSeekUs : null;
        if (client === this._lyrics &&
            (!client || (lineIndexAt === this._lineIndexAt && seekFn === this._lyricSeekUs)))
            return;
        this._unlinkLyrics();
        this._lyrics = client;
        this._lineIndexAt = client ? lineIndexAt : null;
        this._lyricSeekUs = seekFn;
        if (client) {
            this._ensureLyricsUi();
            const onChanged = detachable(this, '_onLyrics');
            this._lyricsLink = [client, client.connect('changed', onChanged), onChanged];
            this._syncLyricsTrack();
        } else {
            this._destroyLyricsUi();
        }
        this._syncFooter();
        this._emitResized();
    }

    // Closes the drawer, which tells the client to stop, and lets go of it.
    _unlinkLyrics() {
        if (this._lyricsOpen)
            this._closeLyricsDrawer(false);
        this._stopLyricsTimer();
        const link = this._lyricsLink;
        this._lyricsLink = null;
        if (!link)
            return;
        const [client, id, fn] = link;
        fn.detach();
        client.disconnect(id);
        client.setOpen(false);
    }

    _destroyLyricsUi() {
        this._lyricsAdj?.disconnectObject(this);
        this._lyricsAdj = null;
        this._lyricsScroll?.disconnectObject(this);
        this._lyricsDrawer?.disconnectObject(this);
        this._lyricsDrawer?.remove_all_transitions();
        this._lyricsDrawer?.destroy();
        this._lyricsToggle?.destroy();
        this._lyricsDrawer = null;
        this._lyricsScroll = null;
        this._lyricsBox = null;
        this._lyricsToggle = null;
        this._lyricsIcon = null;
        this._lyricsChevron = null;
        this._lyricsLines = [];
        this._lyricsRows = [];
        this._lyricsLineCanClick = [];
        this._lyricsRendered = null;
        this._lyricsOffsets = null;
    }

    _ensureLyricsUi() {
        if (this._lyricsToggle || this._destroyed || !this._root)
            return;
        this._lyricsIcon = new HairlineIcon({
            kind: 'lyrics',
            size: 16,
            style_class: 'hippocrene-pill-icon',
        });
        this._lyricsChevron = new HairlineIcon({
            kind: 'chevron',
            size: 14,
            style_class: 'hippocrene-pill-chevron',
        });
        const label = new St.Label({
            style_class: 'hippocrene-footer-label',
            text: _('Lyrics'),
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        label.clutter_text.single_line_mode = true;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricsToggle = new FlatButton({
            style_class: 'hippocrene-footer hippocrene-lyrics-toggle',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            accessible_name: _('Lyrics'),
            visible: false,
            child: _box({style: 'spacing: 8px;', x_expand: true}, [
                this._lyricsIcon,
                label,
                this._lyricsChevron,
            ]),
        });
        this._lyricsToggle.connect('clicked', () => {
            if (this._lyricsOpen)
                this._closeLyricsDrawer(true);
            else
                this._openLyricsDrawer(true);
        });
        // The queue toggle, once built, goes in front of it.
        this._footerRow.insert_child_at_index(this._lyricsToggle, 0);

        this._lyricsBox = new FlatBox({
            style_class: 'hippocrene-lyrics-list',
            vertical: true,
            x_expand: true,
        });
        this._lyricsScroll = new St.ScrollView({
            style_class: 'hippocrene-lyrics-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this._lyricsScroll.set_child(this._lyricsBox);
        // A turn of the wheel is the owner reading ahead, so auto-scroll waits.
        this._lyricsScroll.connectObject('scroll-event', () => {
            this._lyricsHoldUntil = GLib.get_monotonic_time() + LYRICS_HOLD_US;
            this._lyricsAdj?.remove_transition?.('value');
            return Clutter.EVENT_PROPAGATE;
        }, this);
        this._lyricsAdj = this._lyricsScroll.vadjustment;
        this._lyricsAdj.connectObject('changed', () => this._lyricsApplyPending(), this);
        this._lyricsDrawer = new FlatWidget({
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            visible: false,
            x_expand: true,
        });
        this._lyricsDrawer.add_child(this._lyricsScroll);
        this._footerSection.add_child(this._lyricsDrawer);
    }

    // The track to look up, or null for none. A stream has no lyrics.
    _lyricsTrackInfo() {
        const model = this._model;
        if (!model || !model.entry || this.isStream)
            return null;
        const track = model.track;
        const title = typeof track?.title === 'string' ? track.title.trim() : '';
        const artist = typeof track?.artist === 'string' ? track.artist.trim() : '';
        if (!title || !artist)
            return null;
        return {
            title,
            artist,
            album: typeof track.album === 'string' ? track.album : '',
            lengthUs: model.lengthUs,
        };
    }

    _lyricsAvailable() {
        return Boolean(this._lyrics) && this._lyricsTrackInfo() !== null;
    }

    _syncLyricsTrack() {
        if (this._destroyed || !this._lyrics)
            return;
        this._lyrics.setTrack(this._lyricsTrackInfo());
        this._lyrics.setOpen(this._shown && this._lyricsOpen);
    }

    _onLyrics() {
        if (this._destroyed || !this._shown || !this._lyricsOpen)
            return;
        this._syncLyricsRows();
    }

    _openLyricsDrawer(animate) {
        if (this._lyricsOpen || this._destroyed || !this._shown || !this._lyricsAvailable())
            return;
        if (this._open)
            this._closeDrawer(false);
        if (this._outputOpen)
            this._closeOutputDrawer(false);
        if (this._queueOpen)
            this._closeQueueDrawer(false);
        this._lyricsOpen = true;
        ++this._lyricsDrawerToken;
        this._lyricsToggle.add_style_class_name('hippocrene-pill-open');
        this._lyricsChevron.setExpanded(true, animate, DRAWER_MS);
        this._lyricsToggle.add_accessible_state(Atk.StateType.EXPANDED);
        this._lyricsDrawer.remove_all_transitions();
        this._lyricsDrawer.show();
        this._lyricsHoldUntil = 0;
        this._lyricsOpenDoneFn ??= detachable(this, '_onLyricsOpened');
        this._syncLyricsRows();
        // Asking for the lyrics can answer at once, and then rebuild the rows.
        this._lyrics.setOpen(true);
        const animated = animate && _animated();
        if (!animated) {
            this._lyricsAnimating = false;
            this._lyricsDrawer.set_height(-1);
            this._emitResized();
            return;
        }
        const target = this._lyricsDrawerTargetHeight();
        this._lyricsAnimating = true;
        this._lyricsDrawer.set_height(0);
        this._lyricsDrawer.disconnectObject(this);
        this._lyricsDrawer.connectObject('notify::height', () => this._emitResized(), this);
        this._lyricsDrawer.ease({
            height: target,
            duration: DRAWER_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUART,
            onComplete: this._lyricsOpenDoneFn,
        });
    }

    _lyricsDrawerTargetHeight() {
        const innerW = this._root.width - 2 * Math.round(PADDING * _scale());
        const [, pref] = this._lyricsScroll.get_preferred_height(innerW);
        return Math.max(0, Math.ceil(pref));
    }

    _closeLyricsDrawer(animate) {
        if (this._destroyed || (!this._lyricsOpen && !this._lyricsDrawer?.visible))
            return;
        this._lyricsOpen = false;
        this._lyricsAnimating = false;
        const token = ++this._lyricsDrawerToken;
        this._stopLyricsTimer();
        this._lyricsAdj?.remove_transition?.('value');
        this._lyrics?.setOpen(false);
        this._lyricsToggle.remove_style_class_name('hippocrene-pill-open');
        this._lyricsChevron.setExpanded(false, animate, CLOSE_MS);
        this._lyricsToggle.remove_accessible_state(Atk.StateType.EXPANDED);
        this._lyricsCloseDoneFn ??= detachable(this, '_onLyricsClosed');
        this._lyricsDrawer.remove_all_transitions();
        if (animate && _animated() && this._shown) {
            this._lyricsDrawer.set_height(this._lyricsDrawer.height);
            this._lyricsDrawer.disconnectObject(this);
            this._lyricsDrawer.connectObject('notify::height', () => this._emitResized(), this);
            this._lyricsDrawer.ease({
                height: 0,
                duration: CLOSE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                onComplete: this._lyricsCloseDoneFn,
            });
            return;
        }
        this._finishLyricsClose(token);
    }

    _onLyricsOpened() {
        if (!this._lyricsOpen || this._destroyed)
            return;
        this._lyricsAnimating = false;
        this._lyricsDrawer.set_height(-1);
        this._lyricsApplyPending();
        this._emitResized();
    }

    _onLyricsClosed() {
        if (!this._lyricsOpen && !this._destroyed)
            this._finishLyricsClose(this._lyricsDrawerToken);
    }

    _finishLyricsClose(token) {
        if (token !== this._lyricsDrawerToken || this._destroyed)
            return;
        this._lyricsAnimating = false;
        this._lyricsDrawer.disconnectObject(this);
        this._lyricsDrawer.hide();
        this._lyricsDrawer.set_height(-1);
        this._clearLyricsRows();
        this._emitResized();
    }

    _clearLyricsRows() {
        this._lyricsBox?.destroy_all_children();
        this._lyricsLines = [];
        this._lyricsRows = [];
        this._lyricsLineCanClick = [];
        this._lyricsCurrent = -1;
        this._lyricsRendered = null;
        this._lyricsOffsets = null;
        this._lyricsPending = false;
        if (this._lyricsAdj)
            this._lyricsAdj.value = 0;
    }

    _lyricsMessage(text, withRetry = false) {
        const label = new St.Label({
            style_class: 'hippocrene-lyrics-empty',
            text,
            x_expand: true,
        });
        label.clutter_text.line_wrap = true;
        this._lyricsBox.add_child(label);
        _text(label, text, true);
        if (!withRetry)
            return;
        const retry = new FlatButton({
            style_class: 'hippocrene-lyrics-retry',
            label: _('Try again'),
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.START,
            accessible_name: _('Try again'),
        });
        retry.connect('clicked', () => this._lyrics?.retry());
        this._lyricsBox.add_child(retry);
    }

    // Builds the rows again only when what they show has changed. Each second
    // of a song is a line highlight, never a rebuild.
    _syncLyricsRows() {
        if (!this._lyricsOpen || this._destroyed || !this._lyrics)
            return;
        const client = this._lyrics;
        const state = client.state;
        const lines = client.lines;
        const code = client.errorCode;
        const done = this._lyricsRendered;
        if (done && done.state === state && done.lines === lines && done.code === code) {
            this._lyricsSchedule();
            return;
        }
        this._clearLyricsRows();
        this._lyricsRendered = {state, lines, code};
        const box = this._lyricsBox;
        switch (state) {
        case 'synced':
        case 'plain': {
            const synced = state === 'synced';
            const canSeekNow = Boolean(this._model?.can?.seek && this._lyricSeekUs);
            for (let i = 0; i < lines.length; i++) {
                const {ms, text} = lines[i];
                const rtl = Boolean(text) && _direction(text) === Clutter.TextDirection.RTL;
                const canClick = synced && Boolean(this._lyricSeekUs) && Boolean(text) &&
                    typeof ms === 'number' && Number.isFinite(ms) && ms >= 0;
                const seekable = canClick && canSeekNow;
                const targetUs = canClick
                    ? this._lyricSeekUs(lines, i, this._model?.lengthUs ?? 0)
                    : null;
                const row = new LyricsRow({
                    style_class: [
                        'hippocrene-lyrics-row',
                        ...(rtl ? ['hippocrene-lyrics-row-rtl'] : []),
                        ...(seekable ? ['hippocrene-lyrics-row-seekable'] : []),
                    ].join(' '),
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                    reactive: seekable,
                    can_focus: seekable,
                    track_hover: seekable,
                    accessible_name: targetUs !== null ? `${formatTime(targetUs)}, ${text}` : '',
                    // Explicit LTR container keeps row layout deterministic
                    // even when the Shell UI itself runs in RTL.
                    text_direction: Clutter.TextDirection.LTR,
                });
                const line = new LyricsLine({
                    style_class: text
                        ? 'hippocrene-lyrics-line'
                        : 'hippocrene-lyrics-line hippocrene-lyrics-gap',
                    text: text || (synced ? '♪' : ''),
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                });
                line.clutter_text.line_wrap = true;
                line.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                if (rtl)
                    line.add_style_class_name('hippocrene-text-rtl');
                row.set_child(line);
                if (canClick)
                    row.connect('clicked', () => this._onLyricsLineClicked(i, row));
                box.add_child(row);
                // A new child takes its parent's direction, so this comes last.
                if (text)
                    _text(line, text, true);
                this._lyricsLines.push(line);
                this._lyricsRows.push(row);
                this._lyricsLineCanClick.push(canClick);
            }
            this._lyricsPending = synced;
            break;
        }
        case 'instrumental':
            this._lyricsMessage(_('Instrumental'));
            break;
        case 'none':
            this._lyricsMessage(_('No lyrics found'));
            break;
        case 'error':
            this._lyricsMessage(_lyricsErrorText(code), true);
            break;
        default:
            this._lyricsMessage(_('Loading lyrics…'));
        }

        if (this._lyricsAnimating && _animated()) {
            const target = this._lyricsDrawerTargetHeight();
            this._lyricsDrawer.remove_transition('height');
            this._lyricsDrawer.ease({
                height: target,
                duration: DRAWER_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                onComplete: this._lyricsOpenDoneFn,
            });
        } else {
            this._lyricsAnimating = false;
            this._lyricsDrawer.set_height(-1);
        }
        this._lyricsSchedule();
        this._emitResized();
    }

    _syncLyricsSeekable() {
        const canSeek = Boolean(this._model?.can?.seek && this._lyrics?.state === 'synced' &&
            this._lyricSeekUs);
        for (let i = 0; i < this._lyricsRows.length; i++) {
            const row = this._lyricsRows[i];
            const seekable = canSeek && Boolean(this._lyricsLineCanClick[i]);
            _set(row, 'reactive', seekable);
            _set(row, 'can_focus', seekable);
            _set(row, 'track_hover', seekable);
            if (seekable)
                row.add_style_class_name('hippocrene-lyrics-row-seekable');
            else
                row.remove_style_class_name('hippocrene-lyrics-row-seekable');
        }
    }

    _onLyricsLineClicked(index, row) {
        if (this._destroyed || !this._shown || !this._lyricsOpen ||
            this._lyrics?.state !== 'synced' || !this._model?.can?.seek)
            return;
        const us = this._lyricSeekUs
            ? this._lyricSeekUs(this._lyrics.lines, index, this._model.lengthUs)
            : null;
        if (us === null)
            return;
        this._spotify?.cancelQueueJump?.();
        // Clear any manual scroll hold before seekTo(), which synchronously emits 'seeked'.
        this._lyricsHoldUntil = 0;
        this._model.seekTo(us);
        this._bar.refresh();
        this._clockUpdate();
        const [x, y] = _centre(row);
        this.emit('ripple', x, y, 0.75);
    }

    _stopLyricsTimer() {
        if (this._lyricsTimer) {
            GLib.source_remove(this._lyricsTimer);
            this._lyricsTimer = 0;
        }
    }

    // Highlights the line the song is on and wakes up again exactly when the
    // next line starts. Nothing runs while paused, hidden, closed or unsynced.
    _lyricsSchedule() {
        this._stopLyricsTimer();
        const client = this._lyrics;
        if (this._destroyed || !client || !this._shown || !this._lyricsOpen ||
            client.state !== 'synced' || this._lyricsLines.length === 0)
            return;
        const model = this._model;
        const lines = client.lines;
        const posMs = model.position() / 1000;
        const index = this._lineIndexAt(lines, posMs);
        this._lyricsHighlight(index);
        const next = lines[index + 1];
        if (!model.playing || !next)
            return;
        const rate = model.rate > 0 ? model.rate : 1;
        const wait = Math.max(1, Math.ceil((next.ms - posMs) / rate) + 2);
        this._lyricsTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._lyricsTimer = 0;
            this._lyricsSchedule();
            return GLib.SOURCE_REMOVE;
        });
    }

    _lyricsHighlight(index) {
        if (index === this._lyricsCurrent)
            return;
        const lines = this._lyricsLines;
        const rows = this._lyricsRows;
        lines[this._lyricsCurrent]?.remove_style_class_name('hippocrene-lyrics-current');
        rows[this._lyricsCurrent]?.remove_style_class_name('hippocrene-lyrics-row-current');
        // The offsets are measured with every line at its normal size.
        this._lyricsMeasure();
        this._lyricsCurrent = index;
        lines[index]?.add_style_class_name('hippocrene-lyrics-current');
        rows[index]?.add_style_class_name('hippocrene-lyrics-row-current');
        this._lyricsScrollToCurrent();
    }

    _lyricsWidth() {
        const w = this._lyricsBox.width;
        return w > 0 ? w : this._root.width - 2 * Math.round(PADDING * _scale());
    }

    _lyricsMeasure() {
        if (this._lyricsOffsets)
            return;
        const width = this._lyricsWidth();
        const items = this._lyricsRows.length === this._lyricsLines.length
            ? this._lyricsRows
            : this._lyricsLines;
        const offsets = [];
        let y = 0;
        for (const item of items) {
            offsets.push(y);
            y += item.get_preferred_height(width)[1];
        }
        this._lyricsOffsets = offsets;
    }

    // The current line sits about a third down the drawer.
    _lyricsScrollToCurrent() {
        const adj = this._lyricsAdj;
        const offset = this._lyricsOffsets?.[this._lyricsCurrent] ?? 0;
        if (!adj || this._lyricsCurrent < 0)
            return;
        const held = GLib.get_monotonic_time() < this._lyricsHoldUntil;
        const laidOut = adj.upper - adj.page_size > 0;
        // Before the first layout the range is empty, so wait for it.
        if (this._lyricsPending || !laidOut) {
            this._lyricsPending = true;
            if (!laidOut)
                return;
        }
        if (held && !this._lyricsPending)
            return;
        const target = clamp(offset - adj.page_size / 3, 0, adj.upper - adj.page_size);
        const jump = this._lyricsPending || !_animated() || !this._shown || this._lyricsAnimating;
        adj.remove_transition?.('value');
        if (jump)
            adj.value = target;
        else
            adj.ease(target, {duration: LYRICS_SCROLL_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        if (!this._lyricsAnimating)
            this._lyricsPending = false;
    }

    // The drawer is still growing, or has not been laid out yet.
    _lyricsApplyPending() {
        if (this._destroyed || !this._lyricsPending || !this._lyricsOpen)
            return;
        this._lyricsScrollToCurrent();
    }

    _emitResized() {
        if (this._destroyed || !this._root.get_stage())
            return;
        const [, height] = this._root.get_preferred_height(this._root.width);
        if (Math.abs(height - this._height) < 0.5)
            return;
        this._height = height;
        this.emit('resized');
    }

    _syncOutputIcon(icon, output) {
        icon?.setKind?.(outputIconKind(output));
    }

    _syncOutput() {
        if (this._destroyed || !this._outputRow)
            return;
        const outputs = this._mixer?.outputs ?? [];
        const active = this._mixer?.activeOutput ?? null;
        const show = active !== null;
        _set(this._outputRow, 'visible', show);
        _set(this._outputSection, 'visible', show);
        if (!show) {
            if (this._outputOpen)
                this._closeOutputDrawer(false);
            return;
        }
        const multiple = outputs.length > 1;
        _text(this._outputLabel, active.chipLabel || active.listLabel, true);
        this._syncOutputIcon(this._outputIcon, active);
        _set(this._outputChevron, 'visible', multiple);
        this._outputButton.reactive = multiple;
        this._outputButton.can_focus = multiple;
        if (multiple)
            this._outputButton.remove_style_class_name('hippocrene-output-static');
        else
            this._outputButton.add_style_class_name('hippocrene-output-static');
        const accessible = active.listLabel || active.chipLabel;
        _set(this._outputButton, 'accessible_name',
            multiple ? _('Audio output: %s').format(accessible) : accessible);
        if (!multiple && this._outputOpen)
            this._closeOutputDrawer(true);
    }

    _openOutputDrawer(animate) {
        if (this._outputOpen || this._destroyed || !this._shown)
            return;
        if ((this._mixer?.outputs?.length ?? 0) <= 1)
            return;
        if (this._open)
            this._closeDrawer(false);
        if (this._queueOpen)
            this._closeQueueDrawer(false);
        if (this._lyricsOpen)
            this._closeLyricsDrawer(false);
        this._outputOpen = true;
        ++this._outputDrawerToken;
        this._outputButton.add_style_class_name('hippocrene-pill-open');
        this._outputChevron.setExpanded(true, animate, DRAWER_MS);
        this._outputButton.add_accessible_state(Atk.StateType.EXPANDED);
        this._outputDrawer.remove_all_transitions();
        this._outputDrawer.show();
        this._syncOutputRows();
        const target = Math.ceil(this._outputDrawerBox.get_preferred_height(this._root.width -
            2 * Math.round(PADDING * _scale()))[1]);
        const animated = animate && _animated();
        if (!animated) {
            this._outputDrawer.set_height(-1);
            this._emitResized();
            return;
        }
        this._outputDrawerOpenDoneFn ??= detachable(this, '_onOutputDrawerOpened');
        this._outputDrawer.set_height(0);
        this._outputDrawer.ease({
            height: target,
            duration: DRAWER_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUART,
            onComplete: this._outputDrawerOpenDoneFn,
        });
        this._outputDrawer.disconnectObject(this);
        this._outputDrawer.connectObject('notify::height', () => this._emitResized(), this);
    }

    _closeOutputDrawer(animate) {
        if (this._destroyed || (!this._outputOpen && !this._outputDrawer?.visible))
            return;
        this._outputOpen = false;
        const token = ++this._outputDrawerToken;
        this._outputButton.remove_style_class_name('hippocrene-pill-open');
        this._outputChevron.setExpanded(false, animate, CLOSE_MS);
        this._outputButton.remove_accessible_state(Atk.StateType.EXPANDED);
        this._outputDrawerCloseDoneFn ??= detachable(this, '_onOutputDrawerClosed');
        this._outputDrawer.remove_all_transitions();
        if (animate && _animated() && this._shown) {
            this._outputDrawer.disconnectObject(this);
            this._outputDrawer.connectObject('notify::height', () => this._emitResized(), this);
            this._outputDrawer.set_height(this._outputDrawer.height);
            this._outputDrawer.ease({
                height: 0,
                duration: CLOSE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                onComplete: this._outputDrawerCloseDoneFn,
            });
            return;
        }
        this._finishOutputDrawerClose(token);
    }

    _onOutputDrawerOpened() {
        if (this._outputOpen && !this._destroyed) {
            this._outputDrawer.set_height(-1);
            this._emitResized();
        }
    }

    _onOutputDrawerClosed() {
        if (!this._outputOpen && !this._destroyed)
            this._finishOutputDrawerClose(this._outputDrawerToken);
    }

    _finishOutputDrawerClose(token) {
        if (token !== this._outputDrawerToken || this._destroyed)
            return;
        this._outputDrawer.disconnectObject(this);
        this._outputDrawer.hide();
        this._outputDrawer.set_height(-1);
        for (const row of this._outputRows.values())
            row.actor.destroy();
        this._outputRows.clear();
        this._outputDrawerBox.destroy_all_children();
        this._emitResized();
    }

    _makeOutputRow(output) {
        const icon = new HairlineIcon({
            kind: outputIconKind(output),
            size: 18,
            style_class: 'hippocrene-row-icon',
        });
        const label = new St.Label({
            style_class: 'hippocrene-row-name',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        label.clutter_text.single_line_mode = true;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const check = new HairlineIcon({
            kind: 'check',
            size: 15,
            style_class: 'hippocrene-row-check',
            opacity: 0,
        });
        const button = new St.Button({
            style_class: 'hippocrene-row-button',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            accessible_role: Atk.Role.RADIO_BUTTON,
            child: _box({style_class: 'hippocrene-row-content', x_expand: true,
                x_align: Clutter.ActorAlign.FILL}, [icon, label, check]),
        });
        const row = {id: output.id, icon, label, check, button, actor: button};
        button.connect('clicked', () => {
            this._mixer.setOutput(row.id);
            const [x, y] = _centre(button);
            this.emit('ripple', x, y, 1);
            this._closeOutputDrawer(true);
        });
        return row;
    }

    _syncOutputRows() {
        if (!this._outputOpen || this._destroyed)
            return;
        const outputs = this._mixer?.outputs ?? [];
        const ids = new Set(outputs.map(o => o.id));
        for (const [id, row] of [...this._outputRows]) {
            if (!ids.has(id)) {
                row.actor.destroy();
                this._outputRows.delete(id);
            }
        }
        outputs.forEach((output, i) => {
            let row = this._outputRows.get(output.id);
            if (!row) {
                row = this._makeOutputRow(output);
                this._outputRows.set(output.id, row);
                this._outputDrawerBox.insert_child_at_index(row.actor, i);
            }
            _text(row.label, output.listLabel || output.chipLabel, true);
            _set(row.button, 'accessible_name', output.listLabel || output.chipLabel);
            row.button.checked = output.active;
            if (output.active)
                row.button.add_accessible_state(Atk.StateType.CHECKED);
            else
                row.button.remove_accessible_state(Atk.StateType.CHECKED);
            _set(row.check, 'opacity', output.active ? 255 : 0);
            this._syncOutputIcon(row.icon, output);
            if (this._outputDrawerBox.get_child_at_index(i) !== row.actor)
                this._outputDrawerBox.set_child_at_index(row.actor, i);
        });
        this._emitResized();
    }

    // ----------------------------------------------------------------- drawer

    _onMixerChanged() {
        if (this._open && this._shown)
            this._syncRows();
    }

    _openDrawer(animate) {
        if (this._open || this._destroyed || !this._shown)
            return;
        if (this._queueOpen)
            this._closeQueueDrawer(false);
        if (this._outputOpen)
            this._closeOutputDrawer(false);
        if (this._lyricsOpen)
            this._closeLyricsDrawer(false);
        this._open = true;
        const token = ++this._drawerToken;
        this._footer.add_style_class_name('hippocrene-pill-open');
        this._chevron.setExpanded(true, animate, DRAWER_MS);
        this._footer.add_accessible_state(Atk.StateType.EXPANDED);
        const onMixer = detachable(this, '_onMixerChanged');
        this._mixerLink = [this._mixer, this._mixer.connect('changed', onMixer), onMixer];
        this._drawer.remove_all_transitions();
        this._drawer.show();
        this._syncRows();
        const target = Math.ceil(this._drawerBox.get_preferred_height(this._root.width -
            2 * Math.round(PADDING * _scale()))[1]);
        const animated = animate && _animated();
        const rows = [...this._rows.values()];
        if (!animated) {
            this._drawer.set_height(-1);
            this._emitResized();
            return;
        }
        this._drawerOpenDoneFn ??= detachable(this, '_onDrawerOpened');
        this._drawer.set_height(0);
        this._drawer.ease({
            height: target,
            duration: DRAWER_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUART,
            onComplete: this._drawerOpenDoneFn,
        });
        this._drawer.disconnectObject(this);
        this._drawer.connectObject('notify::height', () => this._emitResized(), this);
        rows.forEach((row, i) => {
            row.actor.opacity = 0;
            row.actor.translation_y = 6 * _scale();
            row.actor.ease({
                opacity: 255,
                translation_y: 0,
                delay: 25 + i * ROW_STAGGER_MS,
                duration: 190,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
            });
        });
    }

    _closeDrawer(animate) {
        if (this._destroyed || (!this._open && !this._drawer?.visible))
            return;
        this._open = false;
        const token = ++this._drawerToken;
        if (this._mixerLink) {
            this._mixerLink[2]?.detach();
            this._mixerLink[0].disconnect(this._mixerLink[1]);
            this._mixerLink = null;
        }
        this._footer.remove_style_class_name('hippocrene-pill-open');
        this._chevron.setExpanded(false, animate, CLOSE_MS);
        this._footer.remove_accessible_state(Atk.StateType.EXPANDED);
        this._drawerCloseDoneFn ??= detachable(this, '_onDrawerClosed');
        this._drawer.remove_all_transitions();
        if (animate && _animated() && this._shown) {
            this._drawer.disconnectObject(this);
            this._drawer.connectObject('notify::height', () => this._emitResized(), this);
            this._drawer.set_height(this._drawer.height);
            this._drawer.ease({
                height: 0,
                duration: CLOSE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                onComplete: this._drawerCloseDoneFn,
            });
            return;
        }
        this._finishDrawerClose(token);
    }

    _onDrawerOpened() {
        if (this._open && !this._destroyed) {
            this._drawer.set_height(-1);
            this._emitResized();
        }
    }

    _onDrawerClosed() {
        if (!this._open && !this._destroyed)
            this._finishDrawerClose(this._drawerToken);
    }

    _finishDrawerClose(token) {
        if (token !== this._drawerToken || this._destroyed)
            return;
        this._drawer.disconnectObject(this);
        this._drawer.hide();
        this._drawer.set_height(-1);
        this._clearRows();
        this._emitResized();
    }

    _clearRows() {
        this._rowWriter.flush();
        for (const row of this._rows.values())
            row.actor.destroy();
        this._rows.clear();
        this._drawerBox.destroy_all_children();
    }

    _streamsOf(entry) {
        return this._mixer.streams.filter(s => entry.streamIds.includes(s.id));
    }

    _makeRow(entry) {
        const icon = new St.Icon({style_class: 'hippocrene-row-icon'});
        const label = new St.Label({
            style_class: 'hippocrene-row-name',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        label.clutter_text.single_line_mode = true;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const check = new HairlineIcon({
            kind: 'check',
            size: 15,
            style_class: 'hippocrene-row-check',
            opacity: 0,
        });
        const button = new St.Button({
            style_class: 'hippocrene-row-button',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            accessible_role: Atk.Role.RADIO_BUTTON,
            child: _box({style_class: 'hippocrene-row-content', x_expand: true,
                x_align: Clutter.ActorAlign.FILL}, [icon, label, check]),
        });
        const row = {
            key: entry.key, entry, icon, label, check, button, slider: null,
            actor: new St.BoxLayout({style_class: 'hippocrene-row', x_expand: true}),
            stale: false,
        };
        row.actor.add_child(button);
        button.connect('clicked', () => {
            this._spotify?.cancelQueueJump?.();
            this._sources.select(entry.key);
            const [x, y] = _centre(button);
            this.emit('ripple', x, y, 1);
        });
        return row;
    }

    _updateRow(row, entry, active) {
        row.entry = entry;
        _text(row.label, entry.name, true);
        _set(row.button, 'accessible_name', entry.name);
        row.button.checked = active;
        if (active)
            row.button.add_accessible_state(Atk.StateType.CHECKED);
        else
            row.button.remove_accessible_state(Atk.StateType.CHECKED);
        _set(row.check, 'opacity', active ? 255 : 0);
        if (row.appId !== entry.appId || !row.icon.gicon) {
            row.appId = entry.appId;
            row.icon.gicon = _gicon(entry.appId);
        }

        const streams = this._streamsOf(entry);
        if (streams.length > 0 && !row.slider) {
            row.slider = this._slider('hippocrene-row-volume',
                _('%s volume').format(entry.name), () => this._syncRows());
            row.slider.connect('notify::value', () => {
                if (row.syncing)
                    return;
                this._rowWriter.set(row.key, row.entry.streamIds, row.slider.value);
            });
            row.actor.add_child(row.slider);
        } else if (streams.length === 0 && row.slider && !row.slider.dragging) {
            row.slider.destroy();
            row.slider = null;
        }
        if (row.slider) {
            _set(row.slider, 'accessible_name', _('%s volume').format(entry.name));
            if (!row.slider.dragging && streams[0] &&
                row.slider.value !== streams[0].volume) {
                row.syncing = true;
                row.slider.value = streams[0].volume;
                row.syncing = false;
            }
        }
    }

    // Rows are matched by key, so a change in one app leaves every other row,
    // and any slider being dragged, exactly as it is.
    _syncRows() {
        if (!this._open || this._destroyed)
            return;
        const entries = this._sources.entries;
        const activeKey = this._sources.active?.key ?? null;
        const keys = new Set(entries.map(e => e.key));
        for (const [key, row] of [...this._rows]) {
            if (keys.has(key))
                continue;
            if (row.slider?.dragging) {
                row.stale = true;
                continue;
            }
            row.actor.destroy();
            this._rows.delete(key);
        }
        const dragging = [...this._rows.values()].some(r => r.slider?.dragging);
        entries.forEach((entry, i) => {
            let row = this._rows.get(entry.key);
            if (!row) {
                row = this._makeRow(entry);
                this._rows.set(entry.key, row);
                this._drawerBox.insert_child_at_index(row.actor, i);
            }
            row.stale = false;
            this._updateRow(row, entry, entry.key === activeKey);
            if (!dragging && this._drawerBox.get_child_at_index(i) !== row.actor)
                this._drawerBox.set_child_at_index(row.actor, i);
        });
        this._emitResized();
    }

    // ---------------------------------------------------------------- destroy

    destroy() {
        if (this._destroyed && !this._root)
            return;
        const alive = !this._destroyed;
        this._destroyed = true;
        if (alive)
            this._endCoverDrag(false);
        this._stopTick();
        for (const [owner, id, fn] of this._links) {
            fn?.detach();
            owner.disconnect(id);
        }
        this._links = [];
        for (const fn of this._barDetachables)
            fn.detach();
        this._barDetachables = [];
        if (this._mixerLink) {
            this._mixerLink[2]?.detach();
            this._mixerLink[0].disconnect(this._mixerLink[1]);
            this._mixerLink = null;
        }
        this._unlinkSpotify();
        this._unlinkLyrics();
        this._queueSlots.clear();
        St.Settings.get().disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        if (alive) {
            this._root?.disconnectObject(this);
            this._coverBin?.disconnectObject(this);
            this._drawer?.disconnectObject(this);
            this._outputDrawer?.disconnectObject(this);
            this._queueDrawer?.disconnectObject(this);
            this._lyricsDrawer?.disconnectObject(this);
            this._lyricsScroll?.disconnectObject(this);
            this._lyricsAdj?.disconnectObject(this);
        }
        this._rowWriter?.destroy();
        this._rowWriter = null;
        this._seekFractionFn?.detach();
        this._seekFractionFn = null;
        this._drawerOpenDoneFn?.detach();
        this._drawerOpenDoneFn = null;
        this._drawerCloseDoneFn?.detach();
        this._drawerCloseDoneFn = null;
        this._outputDrawerOpenDoneFn?.detach();
        this._outputDrawerOpenDoneFn = null;
        this._outputDrawerCloseDoneFn?.detach();
        this._outputDrawerCloseDoneFn = null;
        this._queueOpenDoneFn?.detach();
        this._queueOpenDoneFn = null;
        this._queueCloseDoneFn?.detach();
        this._queueCloseDoneFn = null;
        this._lyricsOpenDoneFn?.detach();
        this._lyricsOpenDoneFn = null;
        this._lyricsCloseDoneFn?.detach();
        this._lyricsCloseDoneFn = null;
        if (alive) {
            this._stopLikeBurst();
            this._hidePlayRing();
        }
        this._finishTextSlide(alive);
        if (this._playRingTimeline) {
            this._playRingTimeline.disconnectObject(this);
            this._playRingTimeline.actor = null;
            this._playRingTimeline = null;
        }
        this._playRingPacer = null;
        if (this._textSlideTimeline) {
            this._textSlideTimeline.disconnectObject(this);
            this._textSlideTimeline.actor = null;
            this._textSlideTimeline = null;
        }
        this._textSlidePacer = null;
        if (this._burstTimeline) {
            this._burstTimeline.disconnectObject(this);
            this._burstTimeline.actor = null;
            this._burstTimeline = null;
        }
        this._burstPacer = null;
        if (this._playRingEffect) {
            this._playRingEffect.release();
            if (alive)
                this._playRing?.remove_effect(this._playRingEffect);
            this._playRingEffect = null;
        }
        this._heartIcon?.destroy();
        this._heartIcon = null;
        this._playIcon?.destroy();
        this._playIcon = null;
        this._bar?.destroy();
        this._bar = null;
        this._radial?.destroy();
        this._radial = null;
        this._cover?.destroy();
        this._cover = null;
        if (alive && this._root) {
            this._root.remove_all_transitions();
            this._coverTilt?.remove_all_transitions();
            this._play.remove_all_transitions();
            this._drawer.remove_all_transitions();
            this._outputDrawer?.remove_all_transitions();
            this._queueDrawer?.remove_all_transitions();
            this._lyricsDrawer?.remove_all_transitions();
            this._lyricsAdj?.remove_transition?.('value');
            this._root.destroy();
        }
        this._rows.clear();
        this._outputRows.clear();
        this._queueRows = [];
        this._queueRendered = null;
        this._lyricsLines = [];
        this._lyricsRows = [];
        this._lyricsRendered = null;
        this._lyricsOffsets = null;
        this._lyricsLineCanClick = [];
        this._likeSparks = null;
        this._accentRgb = null;
        this.disconnectAll();
        for (const prop of ['_root', '_head', '_info', '_coverBin', '_coverTilt', '_title', '_subtitle',
            '_appRow', '_appIcon', '_appName', '_appLink', '_appSystem', '_resolvedApp', '_likeWrap', '_like', '_sparkLayer',
            '_timeline', '_elapsed', '_total', '_controls', '_left', '_middle', '_right', '_streamRow',
            '_outputSection', '_outputRow', '_outputButton', '_outputIcon', '_outputLabel', '_outputChevron',
            '_outputDrawer', '_outputDrawerBox',
            '_play', '_playRing', '_playRingRgb', '_shuffle', '_repeat', '_prev', '_back', '_forward',
            '_next', '_mute', '_volume', '_streamMute', '_streamVolume', '_footerSection', '_footerRow', '_footer',
            '_footerLabel', '_chevron', '_queueToggle', '_queueLabel', '_queueIcon', '_queueChevron',
            '_spotifyStatus', '_drawer', '_drawerBox', '_queueDrawer', '_queueScroll', '_queueBox',
            '_lyrics', '_lineIndexAt', '_lyricSeekUs', '_lyricsToggle', '_lyricsIcon', '_lyricsChevron', '_lyricsScroll',
            '_lyricsBox', '_lyricsDrawer', '_lyricsAdj',
            '_model', '_sources', '_mixer', '_spotify', '_HeartIcon'])
            this[prop] = null;
    }
}
