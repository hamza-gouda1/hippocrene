// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Card} from './card.js';
import {Cover} from './cover.js';
import {CoverFlight} from './coverFlight.js';
import {Liquid} from './liquid.js';
import {Envelope, clamp, normalizeNotchRect} from './motionLogic.js';
import {fitNotchTitle} from './notchTitleLogic.js';
import {controlMode} from './nowPlayingLogic.js';
import {detachable, installSafeEmitter} from './signals.js';
import {isLightShell, relativeLuminance} from './themeLogic.js';

const THUMB = 22;
const RING = 28;
const RING_STEPS = 90;
const BARS = 4;
const BAR_REST = 0.22;
const VOLUME_STEP = 0.05;
const FULL_HEIGHT_INSET = 2;
const ENTRANCE_DELAY = 140;

function _validRect(rect) {
    return !!rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) &&
        Number.isFinite(rect.width) && Number.isFinite(rect.height) &&
        rect.width > 0 && rect.height > 0;
}

function _measureStageRect(actor) {
    if (!actor || !actor.mapped)
        return null;
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    const rect = {x, y, width, height};
    return _validRect(rect) ? rect : null;
}

/** A menu that opens below `anchor` rather than below its own button. */
class CardMenu extends PopupMenu.PopupMenu {
    constructor(sourceActor, anchor, onBeforeOpen = null, onBeforeClose = null) {
        super(sourceActor, 0.5, St.Side.TOP);
        this._anchor = anchor;
        this._onBeforeOpen = onBeforeOpen;
        this._onBeforeClose = onBeforeClose;
        this.actor.remove_style_class_name('popup-menu');
        this.actor.add_style_class_name('hippocrene-menu');
        this.box.remove_style_class_name('popup-menu-content');
        this.box.add_style_class_name('hippocrene-menu-content');
        // Card renders its own liquid silhouette; the invisible BoxPointer border
        // widget would otherwise allocate a card-sized Cairo surface every open.
        if (this._boxPointer?._border)
            this._boxPointer._border.visible = false;
        // The Shell always draws menus and the panel into a buffer of their own.
        // Mutter does not always clear that buffer first. An opaque menu hides
        // that, but soft text edges over a clear one build up until jagged.
        this.actor.offscreen_redirect = Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY;
    }

    // The liquid animates the opening, so the Shell's own animation stays off.
    open(_animate) {
        if (this.isOpen)
            return;
        this._onBeforeOpen?.();
        super.open(BoxPointer.PopupAnimation.NONE);
        // PopupMenu.open() places the box under the source actor, so the anchor
        // is set after it. The button stays the source actor. The Shell uses it
        // to switch menus as the pointer moves, and the anchor would include the clock.
        this._boxPointer.setPosition(this._anchor, 0.5);
        // Move focus into the menu so pressing Space toggles playback rather
        // than hitting PanelMenu.Button / PopupMenu's Space-to-close handler.
        this.actor?.grab_key_focus();
    }

    _emitMenuClosed() {
        this.emit('menu-closed');
    }

    close(_animate) {
        this._onBeforeClose?.();
        if (this._activeMenuItem)
            this._activeMenuItem.active = false;
        if (!this._destroyed && this._boxPointer?.visible) {
            this._menuClosedFn ??= detachable(this, '_emitMenuClosed');
            // The liquid and cover flight animate the close, so the Shell's
            // own popup animation stays off (also prevents external BoxPointer patches).
            this._boxPointer.close(BoxPointer.PopupAnimation.NONE, this._menuClosedFn);
        }
        if (!this.isOpen)
            return;
        this.isOpen = false;
        this.emit('open-state-changed', false);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._menuClosedFn?.detach();
        this._menuClosedFn = null;
        this.disconnectObject(Main.panel);
        this.sourceActor?.disconnectObject(this);
        if (this.actor)
            global.focus_manager.remove_group(this.actor);
        const actor = this.actor;
        const boxPointer = this._boxPointer;
        boxPointer?.remove_all_transitions();
        super.destroy();
        if (actor)
            actor._delegate = null;
        if (boxPointer)
            boxPointer._delegate = null;
        this._anchor = null;
        this._onBeforeOpen = null;
        this._onBeforeClose = null;
        this.sourceActor = null;
        this.focusActor = null;
        this._boxPointer = null;
        this.actor = null;
        this.box = null;
    }
}

installSafeEmitter(CardMenu.prototype);

const NotchButton = GObject.registerClass({
    Signals: {
        'secondary-click': {param_types: [GObject.TYPE_UINT]},
        'volume-scroll': {param_types: [GObject.TYPE_DOUBLE]},
    },
}, class HippocreneNotchButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Hippocrene', true);
        this.add_style_class_name('hippocrene-notch-button');
    }

    _onDestroy() {
        super._onDestroy();
        this.menu = null;
        this._delegate = null;
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const button = event.get_button();
            if (button === Clutter.BUTTON_MIDDLE || button === Clutter.BUTTON_SECONDARY) {
                this.emit('secondary-click', button);
                return Clutter.EVENT_STOP;
            }
        }
        if (type === Clutter.EventType.SCROLL) {
            const steps = {
                [Clutter.ScrollDirection.UP]: 1,
                [Clutter.ScrollDirection.DOWN]: -1,
                [Clutter.ScrollDirection.SMOOTH]: -event.get_scroll_delta()[1],
            }[event.get_scroll_direction()] ?? 0;
            if (Number.isFinite(steps) && steps !== 0)
                this.emit('volume-scroll', steps * VOLUME_STEP);
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_event(event);
    }
});

export class Notch {
    constructor({model, sources, mixer, levels, settings, spotify = null}) {
        this._model = model;
        this._sources = sources;
        this._mixer = mixer;
        this._levels = levels;
        this._settings = settings;
        this._spotify = spotify;
        this._HeartIconClass = null;
        this._lyrics = null;
        this._lineIndexAt = null;
        this._lyricSeekUs = null;
        this._cardInst = null;
        this._flightInst = null;
        this._calm = false;
        this._destroyed = false;
        this._envelope = new Envelope();
        this._swell = new Float32Array(3);
        this._clock = 0;
        this._laterId = 0;
        this._ringStep = -1;
        this._fullTitle = null;
        this._titleText = null;
        this._titleWidth = -1;
        this._barsMoving = false;
        this._isLight = false;
        this._pendingOpenFlight = null;
        this._pendingFlightTimer = 0;
        this._openFlightRetries = 0;
        this._lastCardCoverRect = null;
        this._reopenCoverRect = null;
        this._anchorAlloc = null;
        this._holderPos = null;
        this._detachables = [];
        this._onBeforeOpenFn = this._det('_ensureCard');
        this._onBeforeCloseFn = this._det('_onBeforeMenuClose');
        this._onCardActivatedFn = this._det('_onCardActivated');
        this._onCardResizedFn = this._det('_queueSync');
        this._onCardRippleFn = this._det('_onCardRipple');
        this._flightEndFn = this._det('_onFlightEnd');
        this._thumbRectFn = this._det('_thumbRect', null);
        this._cardCoverRectFn = this._det('_cardCoverRect', null);
        this._reopenFlightTargetFn = this._det('_reopenFlightTarget', null);
        this._liquidBodyRectBuf = {x: 0, y: 0, width: 1, height: 1};
        this._liquidBodyRectFn = this._det('_liquidBodyRect', null);

        this._anchor = Main.panel._centerBox;
        this._panelRedirect = Main.panel.offscreen_redirect;
        this._isLight = this._detectLight();
        this._buildLiquid();
        this._buildButton();
        this._buildMenu();
        this._connect();
        this._syncMotion();
        this._syncTheme();
        this._sync();
    }

    get _card() {
        return this._ensureCard();
    }

    get _flight() {
        return this._ensureFlight();
    }

    _ensureCard() {
        if (this._cardInst)
            return this._cardInst;
        if (this._destroyed || !this._button)
            return null;
        const card = new Card({
            model: this._model,
            sources: this._sources,
            mixer: this._mixer,
            spotify: this._spotify,
            HeartIcon: this._HeartIconClass,
            makeCover: options => new Cover(options),
        });
        card.setCalm(this._calm);
        card.setLight(this._isLight);
        if (this._lyrics)
            card.setLyrics(this._lyrics, this._lineIndexAt, this._lyricSeekUs);
        this._cardInst = card;
        this._button.menu.box.add_child(card.actor);
        card.actor.connectObject(
            'notify::allocation', () => this._queueSync(),
            'notify::mapped', () => this._queueSync(),
            this);
        card.connectObject(
            'activated', this._onCardActivatedFn,
            'resized', this._onCardResizedFn,
            'ripple', this._onCardRippleFn,
            this);
        return card;
    }

    _ensureFlight() {
        if (this._flightInst)
            return this._flightInst;
        if (this._destroyed || !this._button)
            return null;
        this._flightInst = new CoverFlight();
        return this._flightInst;
    }

    _isStream() {
        return this._cardInst
            ? this._cardInst.isStream
            : controlMode(this._model?.entry, this._model?.can) === 'stream';
    }

    _det(method, fallback = null) {
        const fn = detachable(this, method, fallback);
        this._detachables.push(fn);
        return fn;
    }

    _cardCoverRect() {
        return this._cardInst?.coverRect() ?? null;
    }

    _reopenFlightTarget() {
        return this._cardInst?.coverRect() ?? this._reopenCoverRect;
    }

    _liquidBodyRect() {
        return this._liquid?.activeBodyRect(this._liquidBodyRectBuf) ?? null;
    }

    _onOutputChanged() {
        this._levels?.restart();
    }

    _onMenuOpenStateChanged(_menu, isOpen) {
        this._onOpenChanged(isOpen);
    }

    _onMenuCapturedEvent(_actor, event) {
        if (!this._button?.menu?.isOpen || !this._cardInst)
            return Clutter.EVENT_PROPAGATE;
        return this._cardInst.handleKeyEvent(event);
    }

    _onCardRipple(_card, x, y, power) {
        this._ripple(x, y, power);
    }

    _onCardActivated() {
        this._button?.menu?.close(BoxPointer.PopupAnimation.NONE);
    }

    toggle() {
        if (this._button?.visible)
            this._button.menu.toggle();
    }

    setSpotify(spotify, HeartIconClass = null) {
        if (!this._button)
            return;
        this._spotify = spotify ?? null;
        if (HeartIconClass)
            this._HeartIconClass = HeartIconClass;
        else if (!this._spotify)
            this._HeartIconClass = null;
        this._cardInst?.setSpotify(this._spotify, HeartIconClass);
        if (this._spotify) {
            this._spotify.setTrack(this._model.player, this._model.track);
            this._spotify.setCardOpen(Boolean(this._button.menu?.isOpen));
        }
    }

    setLyrics(lyrics, lineIndexAt = null, lyricSeekUs = null) {
        if (!this._button)
            return;
        this._lyrics = lyrics ?? null;
        this._lineIndexAt = this._lyrics ? (lineIndexAt ?? null) : null;
        this._lyricSeekUs = this._lyrics ? (lyricSeekUs ?? null) : null;
        this._cardInst?.setLyrics(this._lyrics, this._lineIndexAt, this._lyricSeekUs);
    }

    destroy() {
        if (this._destroyed || !this._button)
            return;
        this._destroyed = true;
        Main.wm.removeKeybinding('toggle-card');
        for (const fn of this._detachables ?? [])
            fn.detach();
        this._detachables = [];
        this._toggleFn = null;
        this._energyFn = null;
        this._pendingOpenFlight = null;
        this._clearPendingFlightTimer();
        this._openFlightRetries = 0;
        this._lastCardCoverRect = null;
        this._reopenCoverRect = null;
        this._anchorAlloc = null;
        this._holderPos = null;
        this._flightInst?.destroy();
        this._flightInst = null;
        this._onBeforeOpenFn = null;
        this._onBeforeCloseFn = null;
        this._onCardActivatedFn = null;
        this._onCardResizedFn = null;
        this._onCardRippleFn = null;
        this._flightEndFn = null;
        this._thumbRectFn = null;
        this._cardCoverRectFn = null;
        this._reopenFlightTargetFn = null;
        this._liquidBodyRectFn = null;
        this._liquidBodyRectBuf = null;
        this._levels.stop();
        for (const object of [this._model, this._mixer, this._settings,
            this._anchor, this._holder, this._themeContext, Main.panel, St.Settings.get(),
            Main.layoutManager, this._button,
            this._button.menu, this._button.menu.actor, this._ring, this._title,
            this._cardInst, this._cardInst?.actor])
            object?.disconnectObject(this);
        this._spotify?.setCardOpen(false);
        this._cardInst?.setShown(false);
        this._button.menu.close(BoxPointer.PopupAnimation.NONE);
        this._anchor.remove_style_class_name('hippocrene-joined');
        this._anchor.remove_style_class_name('hippocrene-light');
        Main.panel.offscreen_redirect = this._panelRedirect;

        // Restyling and closing above can still queue an update, so stop that
        // first and only then drop whatever is already queued.
        const button = this._button;
        const menu = button.menu;
        this._button = null;
        if (this._laterId)
            global.compositor.get_laters().remove(this._laterId);
        this._laterId = 0;

        this._cardInst?.destroy();
        this._cardInst = null;
        this._thumb.destroy();
        this._thumb = null;
        button.destroy();
        menu?.disconnectAll();
        this._liquid.destroy();
        this._liquid = null;
        this._holder.destroy();
        this._holder = null;

        this._ring = null;
        this._title = null;
        this._fullTitle = null;
        this._titleText = null;
        this._bars = null;
        this._model = null;
        this._sources = null;
        this._mixer = null;
        this._levels = null;
        this._settings = null;
        this._spotify = null;
        this._HeartIconClass = null;
        this._lyrics = null;
        this._lineIndexAt = null;
        this._lyricSeekUs = null;
        this._anchor = null;
        this._themeContext = null;
        this._envelope = null;
        this._swell = null;
    }

    // An empty first child of the centre box. The liquid inside it is drawn
    // above the panel's background, below the clock, and free to leave the box.
    _buildLiquid() {
        this._holder = new St.Widget({
            style_class: 'hippocrene-holder',
            layout_manager: new Clutter.FixedLayout(),
            width: 0,
            height: 0,
            reactive: false,
            visible: false,
        });
        this._anchor.insert_child_at_index(this._holder, 0);
        this._energyFn = this._det('_nextEnergy');
        this._liquid = new Liquid({
            parent: this._holder,
            energy: this._energyFn,
            light: this._isLight,
        });
    }

    _keepHolderBehind() {
        if (!this._anchor || !this._holder || this._holder.get_parent() !== this._anchor)
            return false;
        if (this._anchor.get_first_child() === this._holder)
            return false;
        this._anchor.set_child_at_index(this._holder, 0);
        this._holderPos = null;
        return true;
    }

    _buildButton() {
        this._button = new NotchButton();
        const row = new St.BoxLayout({
            style_class: 'hippocrene-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const frame = new St.Widget({
            style_class: 'hippocrene-thumb',
            layout_manager: new Clutter.BinLayout(),
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._thumb = new Cover({size: THUMB, radius: THUMB / 2});
        this._thumb.actor.set({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._ring = new St.DrawingArea({
            width: RING,
            height: RING,
            x_expand: true,
            y_expand: true,
        });
        this._ring.connectObject('repaint', area => this._drawRing(area), this);
        frame.add_child(this._thumb.actor);
        frame.add_child(this._ring);

        this._title = new St.Label({
            style_class: 'hippocrene-notch-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title.clutter_text.single_line_mode = true;
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._title.connectObject(
            'style-changed', () => {
                this._fitTitle();
                this._queueSync();
            },
            'notify::mapped', () => this._fitTitle(),
            this);

        const bars = new St.BoxLayout({
            style_class: 'hippocrene-bars',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._bars = [];
        for (let i = 0; i < BARS; i++) {
            const bar = new St.Widget({style_class: 'hippocrene-bar', scale_y: BAR_REST});
            bar.set_pivot_point(0.5, 0.5);
            bars.add_child(bar);
            this._bars.push(bar);
        }

        row.add_child(frame);
        row.add_child(this._title);
        row.add_child(bars);
        this._button.add_child(row);
        this._button.connectObject(
            'secondary-click', (_b, number) => {
                if (number === Clutter.BUTTON_MIDDLE)
                    this._model.togglePlay();
                else
                    this._ensureCard()?.activateApp();
            },
            'volume-scroll', (_b, change) => {
                if (this._model.volume !== null)
                    this._model.setVolume(clamp(this._model.volume + change, 0, 1));
            }, this);
    }

    _buildMenu() {
        const menu = new CardMenu(
            this._button, this._anchor, this._onBeforeOpenFn, this._onBeforeCloseFn);
        this._button.setMenu(menu);
        menu.connectObject('open-state-changed', this._det('_onMenuOpenStateChanged'), this);

        const clock = Main.panel.statusArea.dateMenu?.container;
        const children = this._anchor.get_children();
        const place = children.includes(clock) ? children.indexOf(clock) + 1 : children.length;
        Main.panel.addToStatusArea('hippocrene', this._button, place, 'center');
    }

    _connect() {
        this._model.connectObject(
            'changed', this._det('_sync'),
            'cover-changed', this._det('_showCover'),
            'seeked', this._det('_syncRing'), this);
        this._mixer.connectObject('output-changed', this._det('_onOutputChanged'), this);
        this._settings.connectObject(
            'changed::motion', () => this._syncMotion(),
            'changed::live-levels', () => this._syncLevels(),
            'changed::title-width', () => this._fitTitle(), this);
        this._anchor.connectObject(
            'notify::allocation', () => {
                if (this._anchor?.mapped && this._anchor.has_allocation()) {
                    const rect = _measureStageRect(this._anchor);
                    if (rect)
                        this._anchorAlloc = rect;
                }
                this._queueSync();
            },
            'style-changed', () => {
                this._queueSync();
            },
            // Other extensions insert at index 0 (or re-insert dateMenu via a later
            // child-added handler, such as Just Perfection), so move the holder back
            // now and also queue a pre-redraw check before the frame paints.
            'child-added', () => {
                this._keepHolderBehind();
                this._queueSync();
            }, this);
        this._holder.connectObject('notify::allocation', () => {
            if (this._holder?.mapped && this._holder.has_allocation()) {
                const [hx, hy] = this._holder.get_transformed_position();
                if (Number.isFinite(hx) && Number.isFinite(hy))
                    this._holderPos = [hx, hy];
            }
            this._queueSync();
        }, this);
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._themeContext.connectObject(
            'notify::scale-factor', () => {
                this._anchorAlloc = null;
                this._holderPos = null;
                this._fitTitle();
                this._queueSync();
            },
            'changed', () => this._syncTheme(),
            this);
        Main.panel.connectObject('style-changed', () => this._syncTheme(), this);
        St.Settings.get().connectObject('notify::color-scheme', () => this._syncTheme(), this);
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._anchorAlloc = null;
            this._holderPos = null;
            this._queueSync();
        }, this);
        this._button.menu.actor.connectObject(
            'captured-event', this._det('_onMenuCapturedEvent', Clutter.EVENT_PROPAGATE), this);
        this._toggleFn = this._det('toggle');
        Main.wm.addKeybinding('toggle-card', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
            this._toggleFn);
    }

    _sync() {
        if (!this._button)
            return;
        const shown = this._model.entry !== null;
        if (!shown && this._button.menu.isOpen)
            this._button.menu.close(BoxPointer.PopupAnimation.NONE);
        if (!shown || this._isStream()) {
            this._lastCardCoverRect = null;
            this._reopenCoverRect = null;
            this._abandonPendingOpenFlight();
        }
        const joining = shown && !this._holder.visible;
        if (joining && this._anchor.mapped && this._anchor.has_allocation()) {
            const rect = _measureStageRect(this._anchor);
            if (rect)
                this._anchorAlloc = rect;
        }
        this._button.visible = shown;
        this._holder.visible = shown;
        if (shown)
            this._keepHolderBehind();
        if (shown)
            this._anchor.add_style_class_name('hippocrene-joined');
        else
            this._anchor.remove_style_class_name('hippocrene-joined');
        this._syncTheme();
        if (joining) {
            const origin = this._holderPos ?? (this._anchorAlloc
                ? [this._anchorAlloc.x, this._anchorAlloc.y] : null);
            if (origin)
                this._liquid.setOrigin(origin[0], origin[1]);
            const initialNotch = this._readAnchorRect();
            if (initialNotch)
                this._liquid.setNotch(initialNotch);
            this._showCover();
        }
        // See CardMenu. The panel's buffer would also grow to cover the liquid,
        // as wide as the screen and as tall as the open card.
        Main.panel.offscreen_redirect = shown
            ? Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY : this._panelRedirect;

        const playing = shown && this._model.playing;
        this._liquid.setPlaying(playing);
        this._thumb.setPlaying(playing);
        if (!playing)
            this._restBars();
        this._spotify?.setTrack(this._model.player, this._model.track);
        if (shown || this._fullTitle !== null)
            this._setTitle(shown ? this._model.title : '');
        this._syncRing();
        this._syncLevels();
        this._queueSync();
    }

    _syncMotion() {
        const calm = this._settings.get_string('motion') === 'calm';
        this._calm = calm;
        this._liquid.setCalm(calm);
        this._cardInst?.setCalm(calm);
    }

    _detectLight() {
        let panelFgLuminance = NaN;
        if (Main.panel?.get_stage?.()) {
            try {
                const c = Main.panel.get_theme_node().get_foreground_color();
                panelFgLuminance = relativeLuminance([c.red / 255, c.green / 255, c.blue / 255]);
            } catch (_e) {
                panelFgLuminance = NaN;
            }
        }
        const scheme = St.Settings.get().color_scheme;
        const colorScheme = scheme === St.SystemColorScheme?.PREFER_LIGHT
            ? 'prefer-light'
            : scheme === St.SystemColorScheme?.PREFER_DARK
                ? 'prefer-dark'
                : 'default';
        return isLightShell({panelFgLuminance, colorScheme});
    }

    _syncTheme() {
        if (!this._button || !this._anchor || !this._liquid)
            return;
        const light = this._detectLight();
        const joined = this._anchor.has_style_class_name('hippocrene-joined');
        if (light && joined)
            this._anchor.add_style_class_name('hippocrene-light');
        else
            this._anchor.remove_style_class_name('hippocrene-light');
        if (light)
            this._button.add_style_class_name('hippocrene-light');
        else
            this._button.remove_style_class_name('hippocrene-light');
        this._liquid.setLight(light);
        this._cardInst?.setLight(light);
        this._thumb?.setLight?.(light);
        if (light !== this._isLight) {
            this._isLight = light;
            this._ring?.queue_repaint();
        }
    }

    _syncLevels() {
        const wanted = this._settings.get_boolean('live-levels') &&
            this._model.entry !== null && this._model.playing;
        if (wanted) {
            this._levels.start();
        } else {
            this._levels.stop();
            this._envelope.reset();
        }
    }

    _coverTexture() {
        return this._cardInst?.coverTexture ?? this._thumb?.texture ?? null;
    }

    _showCover() {
        if (!this._button || this._model.entry === null)
            return;
        const cover = this._model.cover;
        this._thumb.show(cover?.pixbuf ?? null, this._model.direction);
        this._liquid.setPalette(cover?.palette ?? null);
        // Use the freshly updated thumbnail texture rather than _coverTexture():
        // Notch connects to 'cover-changed' before the lazily built Card does.
        this._flightInst?.updateCover(cover?.pixbuf ?? null,
            this._model.playing ? 1 : 0, this._thumb?.texture ?? null);
        if (!this._flightInst?.active && !this._pendingOpenFlight)
            this._onFlightEnd();
    }

    _setTitle(text) {
        if (!this._button || text === this._fullTitle)
            return;
        const first = this._fullTitle === null;
        this._fullTitle = text;
        this._button.accessible_name = text;
        this._fitTitle();
        if (!first && this._title.mapped) {
            this._title.set({opacity: 0, translation_y: 10 * this._model.direction});
            this._title.ease({
                opacity: 255,
                translation_y: 0,
                duration: 300,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    /** As wide as its fitted text while closed, and the full title width while open. */
    _fitTitle() {
        if (!this._button)
            return;
        const scale = this._themeContext?.scale_factor ?? 1;
        const limit = this._settings.get_int('title-width') * scale;
        const full = this._fullTitle ?? '';
        let shown = full;
        if (full && this._title.get_stage()) {
            const layout = this._title.clutter_text.create_pango_layout('');
            shown = fitNotchTitle(full, limit, s => {
                layout.set_text(s, -1);
                return layout.get_pixel_size()[0];
            });
        }
        if (shown !== this._titleText) {
            this._titleText = shown;
            this._title.text = shown;
            const rtl = Pango.find_base_dir(shown, -1) === Pango.Direction.RTL;
            this._title.text_direction = rtl
                ? Clutter.TextDirection.RTL
                : Clutter.TextDirection.LTR;
            this._title.clutter_text.line_alignment = rtl
                ? Pango.Alignment.RIGHT
                : Pango.Alignment.LEFT;
        }
        const [, natural] = this._title.clutter_text.get_preferred_width(-1);
        const width = this._button.menu.isOpen
            ? limit : Math.min(limit, Math.ceil(natural) + 1);
        if (width === this._titleWidth)
            return;
        this._titleWidth = width;
        if (this._title.mapped) {
            this._title.ease({
                width,
                duration: 300,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._title.width = width;
        }
    }

    _thumbRect() {
        const thumb = this._thumb?.actor;
        if (!thumb?.mapped || !this._button?.visible)
            return null;
        const [x, y] = thumb.get_transformed_position();
        const [width, height] = thumb.get_transformed_size();
        if (!Number.isFinite(x) || !Number.isFinite(y) || !(width > 0) || !(height > 0))
            return null;
        return {
            x,
            y,
            width,
            height,
            radius: Math.min(width, height) / 2,
        };
    }

    _onBeforeMenuClose() {
        if (!this._button || !this._cardInst)
            return;
        const rect = this._cardInst.coverRect();
        if (rect) {
            this._lastCardCoverRect = rect;
            this._reopenCoverRect = rect;
        }
    }

    _clearPendingFlightTimer() {
        if (this._pendingFlightTimer) {
            GLib.source_remove(this._pendingFlightTimer);
            this._pendingFlightTimer = 0;
        }
    }

    _abandonPendingOpenFlight() {
        this._clearPendingFlightTimer();
        this._pendingOpenFlight = null;
        this._openFlightRetries = 0;
        this._flightInst?.cancel();
        this._onFlightEnd();
    }

    _retryPendingOpenFlight() {
        if (!this._pendingOpenFlight)
            return;
        if (this._openFlightRetries < 8) {
            this._openFlightRetries++;
            this._queueSync();
        } else {
            this._abandonPendingOpenFlight();
        }
    }

    _onFlightEnd() {
        this._reopenCoverRect = null;
        if (this._thumb?.actor)
            this._thumb.actor.opacity = 255;
        if (this._cardInst?.coverActor)
            this._cardInst.coverActor.opacity = 255;
    }

    _onOpenChanged(isOpen) {
        if (!isOpen) {
            this._spotify?.setCardOpen(false);
            this._cardInst?.setShown(false);
            this._fitTitle();
            if (this._cardInst) {
                for (const row of [this._cardInst._head, ...this._cardInst.actor.get_children(),
                    ...this._cardInst.entranceActors]) {
                    if (!row)
                        continue;
                    row.remove_transition('opacity');
                    row.remove_transition('translation-y');
                    row.set({opacity: 255, translation_y: 0});
                }
            }
            const animated = St.Settings.get().enable_animations;
            const calm = this._settings.get_string('motion') === 'calm';
            const canFly = animated && !this._isStream() && this._button?.visible;
            this._clearPendingFlightTimer();
            this._pendingOpenFlight = null;
            this._liquid.close();
            this._queueSync();
            if (canFly && (this._flightInst?.active || this._lastCardCoverRect)) {
                if (this._cardInst?.coverActor)
                    this._cardInst.coverActor.opacity = 255;
                if (this._thumb?.actor)
                    this._thumb.actor.opacity = 0;
                const from = this._lastCardCoverRect;
                this._lastCardCoverRect = null;
                const started = this._ensureFlight()?.fly({
                    from,
                    getTarget: this._thumbRectFn,
                    direction: 'close',
                    calm,
                    pixbuf: this._model.cover?.pixbuf ?? null,
                    texture: this._coverTexture(),
                    gain: this._model.playing ? 1 : 0,
                    light: this._isLight,
                    durationMs: calm ? 280 : 420,
                    onEnd: this._flightEndFn,
                });
                if (!started)
                    this._onFlightEnd();
            } else {
                this._lastCardCoverRect = null;
                this._reopenCoverRect = null;
                this._flightInst?.cancel();
                this._onFlightEnd();
            }
            return;
        }
        const card = this._ensureCard();
        if (!card)
            return;
        this._spotify?.setTrack(this._model.player, this._model.track);
        this._model.retryArtwork?.();
        card.setShown(true);
        this._spotify?.setCardOpen(true);
        this._fitTitle();
        for (const row of [card._head, ...card.actor.get_children(),
            ...card.entranceActors]) {
            if (!row)
                continue;
            row.remove_transition('opacity');
            row.remove_transition('translation-y');
            row.set({opacity: 255, translation_y: 0});
        }
        const animated = St.Settings.get().enable_animations;
        const calm = this._settings.get_string('motion') === 'calm';
        const canFly = animated && !card.isStream && this._button?.visible;
        let flyOpen = false;
        this._openFlightRetries = 0;
        const wasFlying = Boolean(this._flightInst?.active);
        if (canFly && wasFlying && (card.coverRect() ?? this._reopenCoverRect)) {
            this._clearPendingFlightTimer();
            this._pendingOpenFlight = null;
            if (this._thumb?.actor)
                this._thumb.actor.opacity = 0;
            if (card.coverActor)
                card.coverActor.opacity = 0;
            const started = this._ensureFlight()?.fly({
                from: this._flightInst.currentRect,
                getTarget: this._reopenFlightTargetFn,
                getThumb: this._thumbRectFn,
                getLiquidBody: this._liquidBodyRectFn,
                direction: 'open',
                calm,
                pixbuf: this._model.cover?.pixbuf ?? null,
                texture: this._coverTexture(),
                gain: this._model.playing ? 1 : 0,
                light: this._isLight,
                durationMs: calm ? 420 : 580,
                onEnd: this._flightEndFn,
            });
            if (started)
                flyOpen = true;
            else
                this._onFlightEnd();
        } else if (canFly) {
            const from = wasFlying ? this._flightInst.currentRect : this._thumbRect();
            if (from) {
                this._pendingOpenFlight = from;
                if (this._thumb?.actor)
                    this._thumb.actor.opacity = wasFlying ? 0 : 255;
                if (card.coverActor)
                    card.coverActor.opacity = 0;
                flyOpen = true;
            }
        }
        if (flyOpen && this._pendingOpenFlight) {
            this._clearPendingFlightTimer();
            this._pendingFlightTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                this._pendingFlightTimer = 0;
                if (!this._destroyed && this._pendingOpenFlight)
                    this._abandonPendingOpenFlight();
                return GLib.SOURCE_REMOVE;
            });
        } else if (!flyOpen) {
            this._clearPendingFlightTimer();
            this._pendingOpenFlight = null;
            this._reopenCoverRect = null;
            this._flightInst?.cancel();
            this._onFlightEnd();
        }
        const rows = flyOpen ? card.entranceActors : card.actor.get_children();
        rows.forEach((row, i) => {
            row.set({opacity: 0, translation_y: 22});
            row.ease({
                opacity: 255,
                translation_y: 0,
                delay: ENTRANCE_DELAY + 50 * i,
                duration: 420,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
        const r = this._readAnchorRect();
        if (r)
            this._ripple(r.x + r.width / 2, r.y + r.height / 2, 0.8);
        this._queueSync();
    }

    _readAnchorRect() {
        let raw = null;
        if (this._anchor?.mapped) {
            if (this._anchor.has_allocation()) {
                raw = _measureStageRect(this._anchor);
                if (raw)
                    this._anchorAlloc = raw;
            } else {
                this._queueSync();
                raw = this._anchorAlloc ? {...this._anchorAlloc} : null;
            }
        }
        if (!raw)
            return null;
        const panelY = Main.panel.get_transformed_position()[1];
        const themeNode = this._anchor.get_stage() ? this._anchor.get_theme_node() : null;
        return normalizeNotchRect(raw, {
            panelY: Number.isFinite(panelY) ? panelY : 0,
            panelHeight: Main.panel.height,
            marginTop: themeNode?.get_margin(St.Side.TOP) ?? 0,
            marginBottom: themeNode?.get_margin(St.Side.BOTTOM) ?? 0,
            fullHeightInset: FULL_HEIGHT_INSET * (this._themeContext?.scale_factor ?? 1),
        });
    }

    _ripple(x, y, power) {
        this._liquid.ripple(x, y, power);
    }

    // Resizing the liquid inside an allocation would start another layout pass,
    // so geometry is read just before the next frame instead.
    _queueSync() {
        if (this._laterId || !this._button)
            return;
        this._laterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW, () => {
                this._laterId = 0;
                this._fitTitle();
                this._syncGeometry();
                return GLib.SOURCE_REMOVE;
            });
    }

    _syncGeometry() {
        if (!this._holder.mapped) {
            this._retryPendingOpenFlight();
            return;
        }
        if (this._keepHolderBehind())
            this._queueSync();
        let holderPos = null;
        if (this._holder.has_allocation()) {
            const [hx, hy] = this._holder.get_transformed_position();
            if (Number.isFinite(hx) && Number.isFinite(hy)) {
                holderPos = [hx, hy];
                this._holderPos = holderPos;
            }
        } else {
            this._queueSync();
            holderPos = this._holderPos ?? (this._anchorAlloc
                ? [this._anchorAlloc.x, this._anchorAlloc.y] : null);
        }
        if (holderPos)
            this._liquid.setOrigin(holderPos[0], holderPos[1]);
        const notch = this._readAnchorRect();
        if (!notch) {
            this._retryPendingOpenFlight();
            return;
        }
        this._liquid.setNotch(notch);

        const cardInst = this._cardInst;
        const card = cardInst?.actor;
        if (this._button.menu.isOpen && card?.mapped) {
            const hasAlloc = card.has_allocation();
            if (hasAlloc || this._liquid.isOpen) {
                const rect = _measureStageRect(card);
                if (rect)
                    this._liquid.open(rect);
                const coverRect = cardInst.coverRect();
                if (coverRect) {
                    this._lastCardCoverRect = coverRect;
                    if (this._pendingOpenFlight && hasAlloc) {
                        const from = this._pendingOpenFlight;
                        this._pendingOpenFlight = null;
                        this._openFlightRetries = 0;
                        this._clearPendingFlightTimer();
                        const calm = this._settings.get_string('motion') === 'calm';
                        const started = this._ensureFlight()?.fly({
                            from,
                            getTarget: this._cardCoverRectFn,
                            getThumb: this._thumbRectFn,
                            getLiquidBody: this._liquidBodyRectFn,
                            direction: 'open',
                            calm,
                            pixbuf: this._model.cover?.pixbuf ?? null,
                            texture: this._coverTexture(),
                            gain: this._model.playing ? 1 : 0,
                            light: this._isLight,
                            durationMs: calm ? 420 : 580,
                            onEnd: this._flightEndFn,
                        });
                        if (!started)
                            this._onFlightEnd();
                    } else if (this._pendingOpenFlight) {
                        this._retryPendingOpenFlight();
                    }
                } else if (this._pendingOpenFlight) {
                    this._retryPendingOpenFlight();
                }
            } else {
                this._retryPendingOpenFlight();
            }
            if (!hasAlloc)
                this._queueSync();
        } else {
            this._retryPendingOpenFlight();
        }
    }

    _nextEnergy(dt) {
        let values;
        if (this._levels.running) {
            values = this._envelope.step(this._levels.values, dt);
        } else {
            // A slow swell. It does not imitate a beat it cannot hear.
            this._clock += dt;
            this._swell[0] = 0.22 + 0.1 * Math.sin(this._clock * 1.1);
            this._swell[1] = 0.3 + 0.12 * Math.sin(this._clock * 0.8 + 2);
            this._swell[2] = 0.26 + 0.1 * Math.sin(this._clock * 1.4 + 4);
            values = this._swell;
        }
        if (this._model.playing) {
            this._moveBars(values);
            this._syncRing();
        }
        if (this._button?.menu.isOpen && this._cardInst?.isStream)
            this._cardInst.setEnergy(this._levels.running, values);
        return values;
    }

    _moveBars(values) {
        if (!this._barsMoving) {
            this._barsMoving = true;
            for (const bar of this._bars)
                bar.remove_all_transitions();
        }
        const [bass, mid, treble] = values;
        const heights = [bass, (bass + mid) / 2, mid, treble];
        for (let i = 0; i < BARS; i++)
            this._bars[i].scale_y = BAR_REST + (1 - BAR_REST) * heights[i];
    }

    _restBars() {
        if (!this._barsMoving)
            return;
        this._barsMoving = false;
        for (const bar of this._bars) {
            bar.ease({
                scale_y: BAR_REST,
                duration: 500,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    _syncRing() {
        const length = this._model.entry ? this._model.lengthUs : 0;
        const step = length > 0
            ? Math.round(clamp(this._model.position() / length, 0, 1) * RING_STEPS) : -1;
        if (step === this._ringStep)
            return;
        this._ringStep = step;
        this._ring.queue_repaint();
    }

    _drawRing(area) {
        if (this._ringStep < 0)
            return;
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        const line = 2 * width / RING;
        const radius = (Math.min(width, height) - line) / 2;
        if (width <= 0 || height <= 0 || radius <= 0) {
            cr.$dispose();
            return;
        }
        cr.setLineWidth(line);
        if (this._isLight)
            cr.setSourceRGBA(43 / 255, 26 / 255, 30 / 255, 0.18);
        else
            cr.setSourceRGBA(1, 1, 1, 0.2);
        cr.arc(width / 2, height / 2, radius, 0, 2 * Math.PI);
        cr.stroke();
        if (this._isLight)
            cr.setSourceRGBA(43 / 255, 26 / 255, 30 / 255, 0.85);
        else
            cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.arc(width / 2, height / 2, radius, -Math.PI / 2,
            -Math.PI / 2 + 2 * Math.PI * this._ringStep / RING_STEPS);
        cr.stroke();
        cr.$dispose();
    }
}
