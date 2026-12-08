// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// The card with fake players: layout, controls, keyboard, dragging and what
// runs while it is hidden or still. The screenshots are for looking at.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {Card} from '../lib/card.js';
import {NowPlaying} from '../lib/nowPlaying.js';

const S = 1e6;
const CARD_X = 740;
const CARD_Y = 40;
const CAN = {play: true, pause: true, next: true, previous: true, seek: true,
    raise: true, control: true};

const COVERS = {
    'art://square': {w: 600, h: 600, palette: [[0.45, 0.85, 0.8], [0.1, 0.3, 0.3], [1, 0.6, 0.5]]},
    'art://wide': {w: 1280, h: 720, palette: [[1, 0.78, 0.35], [0.3, 0.2, 0.1], [1, 0.5, 0.4]]},
};

class FakeCover {
    constructor({size, radius}) {
        this.actor = new St.Widget({style: `border-radius: ${radius}px;`});
        this.actor.set_size(size, size);
        this.shown = [];
        this.playing = false;
        this.destroyed = 0;
    }

    show(pixbuf, direction) {
        this.shown.push([pixbuf?.id ?? null, direction]);
        const c = pixbuf?.colour ?? [0.3, 0.3, 0.35];
        const f = v => Math.round(v * 255);
        this.actor.style = `background-color: rgb(${f(c[0])}, ${f(c[1])}, ${f(c[2])});` +
            'border-radius: 16px;';
    }

    setPlaying(p) {
        this.playing = p;
    }

    setSize(w, h) {
        this.actor.set_size(w, h);
    }

    destroy() {
        this.destroyed++;
    }
}

class FakePlayer extends EventEmitter {
    constructor(id, identity, desktopEntry) {
        super();
        this.id = id;
        this.identity = identity;
        this.desktopEntry = desktopEntry;
        this.status = 'Playing';
        this.track = {trackId: '/1', title: '', artist: '', album: '', artUrl: '', url: '',
            lengthUs: 0};
        this.can = {...CAN};
        this.shuffle = false;
        this.loop = 'None';
        this.positionUs = 0;
        this.seeks = [];
        this.calls = [];
    }

    async getPosition() {
        return this.positionUs;
    }

    async setPosition(us) {
        this.seeks.push(us);
        return true;
    }

    async seekBy(us) {
        this.seeks.push(['by', us]);
        return true;
    }

    async playPause() {
        this.status = this.status === 'Playing' ? 'Paused' : 'Playing';
        this.emit('changed');
        return true;
    }

    async next() {
        this.calls.push('next');
        return true;
    }

    async previous() {
        this.calls.push('previous');
        return true;
    }

    async raise() {
        this.calls.push('raise');
        return true;
    }

    async setShuffle(v) {
        this.shuffle = v;
        this.emit('changed');
        return true;
    }

    async setLoop(v) {
        this.loop = v;
        this.emit('changed');
        return true;
    }
}

class FakeSources extends EventEmitter {
    constructor() {
        super();
        this.entries = [];
        this.players = new Map();
        this.active = null;
    }

    add(entry, player = null) {
        this.entries.push(entry);
        if (player)
            this.players.set(entry.key, player);
    }

    playerFor(entry) {
        return this.players.get(entry?.key) ?? null;
    }

    select(key) {
        this.active = this.entries.find(e => e.key === key) ?? null;
        this.emit('changed');
        return true;
    }
}

class FakeMixer extends EventEmitter {
    constructor() {
        super();
        this.streams = [];
        this.volumes = [];
    }

    setVolume(id, v) {
        this.volumes.push([id, v]);
        const s = this.streams.find(x => x.id === id);
        if (s)
            s.volume = v;
        return true;
    }

    setMuted(id, m) {
        const s = this.streams.find(x => x.id === id);
        if (s)
            s.muted = m;
        return true;
    }
}

const artwork = {
    async load(url) {
        const c = COVERS[url];
        if (!c)
            return null;
        return {
            pixbuf: {id: url, colour: c.palette[0].map(v => v * 0.6),
                get_width: () => c.w, get_height: () => c.h},
            palette: c.palette,
        };
    },
};

function stream(id, name, volume = 0.6, muted = false) {
    return {id, name, appId: '', iconName: '', volume, muted};
}

export default async function ({wait, shot}) {
    const result = {failed: [], checks: {}};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const self = Extension.lookupByURL(import.meta.url);
    self.gettext ??= s => s;
    self.ngettext ??= (one, many, n) => n === 1 ? one : many;
    const home = GLib.getenv('HOME');
    const sheet = Gio.File.new_for_path(
        `${home}/.local/share/gnome-shell/extensions/hippocrene@hamza-gouda/stylesheet.css`);
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    theme.load_stylesheet(sheet);

    let backdrop = null;
    let holder = null;
    let model = null;
    let card = null;
    let cover = null;
    let inhibited = false;
    try {
        backdrop = new St.Widget({
            style: 'background-color: #171a21;',
            x: CARD_X - 60, y: CARD_Y - 20, width: 560, height: 900,
        });
        Main.layoutManager.uiGroup.add_child(backdrop);
        holder = new St.Widget({layout_manager: new Clutter.FixedLayout()});
        holder.set_position(CARD_X, CARD_Y);
        Main.layoutManager.uiGroup.add_child(holder);

        // ----------------------------------------------------------- the fakes
        const sources = new FakeSources();
        const mixer = new FakeMixer();
        const music = new FakePlayer('music', 'Harmony', 'harmony');
        music.track = {trackId: '/m/1', title: 'Blue in Green', artist: 'Miles Davis',
            album: 'Kind of Blue', artUrl: 'art://square', url: '', lengthUs: 337 * S};
        music.positionUs = 61 * S;
        const video = new FakePlayer('video', 'Browser', 'browser');
        video.can = {...CAN, next: false, previous: false};
        video.shuffle = null;
        video.loop = null;
        video.track = {trackId: '/v/1', title: 'A short film about waves', artist: 'Channel',
            album: '', artUrl: 'art://wide', url: '', lengthUs: 754 * S};
        video.positionUs = 100 * S;
        const mEntry = {key: 'media:music', name: 'Harmony', appId: 'harmony', kind: 'media',
            playerId: 'music', streamIds: [1, 2], playing: true};
        const vEntry = {key: 'media:video', name: 'Browser', appId: 'browser', kind: 'media',
            playerId: 'video', streamIds: [3], playing: true};
        const sEntry = {key: 'stream:app:game', name: 'Game Sounds', appId: 'game',
            kind: 'stream', playerId: null, streamIds: [4], playing: true};
        mixer.streams = [stream(1, 'Harmony', 0.7), stream(2, 'Harmony', 0.5),
            stream(3, 'Browser', 0.4), stream(4, 'Game', 0.8)];

        sources.players.set(mEntry.key, music);
        sources.players.set(vEntry.key, video);
        model = new NowPlaying({sources, mixer, artwork, coverSize: 296});
        card = new Card({model, sources, mixer, makeCover: o => {
            cover = new FakeCover(o);
            return cover;
        }});
        holder.add_child(card.actor);
        const ripples = [];
        card.connect('ripple', (o, x, y, p) => ripples.push([x, y, p]));
        let resizes = 0;
        card.connect('resized', () => resizes++);

        const choose = async (entry, entries = [entry]) => {
            sources.entries = entries;
            sources.active = entry;
            sources.emit('changed');
            await wait(350);
        };
        const bar = card._bar;
        let repaints = 0;
        bar.actor.connect('repaint', () => repaints++);

    // ------------------------------------------------------------- helpers
    const walk = (actor, fn) => {
        fn(actor);
        for (const child of actor.get_children?.() ?? [])
            walk(child, fn);
    };
    const visible = actor => {
        for (let a = actor; a; a = a.get_parent()) {
            if (!a.visible)
                return false;
            if (a === card.actor)
                return true;
        }
        return false;
    };
    const box = a => {
        const [x, y] = a.get_transformed_position();
        const [w, h] = a.get_transformed_size();
        return {x, y, r: x + w, b: y + h, w, h};
    };
    const leaves = () => {
        const list = [];
        const add = (name, a) => {
            if (a && visible(a))
                list.push([name, a]);
        };
        const c = card;
        add('cover', c._coverBin);
        add('appRow', c._appRow);
        add('title', c._title);
        add('subtitle', c._subtitle);
        add('bar', c._bar.actor);
        add('elapsed', c._elapsed);
        add('total', c._total);
        for (const k of ['_shuffle', '_repeat', '_prev', '_back', '_play', '_forward',
            '_next', '_mute', '_volume', '_streamMute', '_streamVolume', '_footer'])
            add(k, c[k]);
        return list;
    };
    const layout = (label, expectCentred = true) => {
        const root = box(card.actor);
        const list = leaves();
        const boxes = list.map(([n, a]) => [n, box(a)]);
        for (const [n, b] of boxes) {
            if (b.x < root.x - 0.5 || b.r > root.r + 0.5 || b.y < root.y - 0.5 ||
                b.b > root.b + 0.5)
                result.failed.push(`${label}: ${n} extends past the card`);
        }
        for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
                const [n1, a] = boxes[i];
                const [n2, b] = boxes[j];
                const overlap = a.x < b.r - 0.5 && b.x < a.r - 0.5 &&
                    a.y < b.b - 0.5 && b.y < a.b - 0.5;
                if (overlap)
                    result.failed.push(`${label}: ${n1} overlaps ${n2}`);
            }
        }
        if (expectCentred && visible(card._middle)) {
            const mids = ['_prev', '_back', '_play', '_forward', '_next']
                .filter(k => visible(card[k])).map(k => box(card[k]));
            const left = Math.min(...mids.map(m => m.x));
            const right = Math.max(...mids.map(m => m.r));
            const off = (left + right) / 2 - (root.x + root.w / 2);
            result.checks[`${label} centre offset`] = Math.round(off * 100) / 100;
            if (Math.abs(off) > 1)
                result.failed.push(`${label}: middle column is ${off} px off centre`);
        }
        if (card.actor.width < 1 || root.h < 100)
            result.failed.push(`${label}: no size`);
        return list;
    };
    const names = label => {
        walk(card.actor, a => {
            if (!visible(a) || !a.reactive || !a.can_focus)
                return;
            if (!a.accessible_name)
                result.failed.push(`${label}: a ${a.constructor.name} has no accessible name`);
        });
    };
    const focusables = () => {
        const set = new Set();
        walk(card.actor, a => {
            if (visible(a) && a.reactive && a.can_focus)
                set.add(a);
        });
        return set;
    };
    const tabOrder = () => {
        const order = [];
        let from = null;
        for (let i = 0; i < 40; i++) {
            if (!card.actor.navigate_focus(from, St.DirectionType.TAB_FORWARD, false))
                break;
            from = global.stage.key_focus;
            if (order.includes(from))
                break;
            order.push(from);
        }
        return order;
    };
    const keys = label => {
        const want = focusables();
        const got = new Set(tabOrder());
        for (const a of want) {
            if (!got.has(a))
                result.failed.push(`${label}: the keyboard cannot reach ${a.constructor.name} ` +
                    `"${a.accessible_name}"`);
        }
        global.stage.set_key_focus(null);
    };
    const check = async (label, {centred = true} = {}) => {
        await wait(150);
        layout(label, centred);
        names(label);
        keys(label);
    };
    const visibleControls = () => ['_shuffle', '_repeat', '_prev', '_back', '_play',
        '_forward', '_next', '_mute', '_volume', '_streamRow', '_footer', '_timeline']
        .filter(k => visible(card[k])).map(k => k.slice(1));
    const crop = async name => {
        await shot(name);
    };

    // -------------------------------------------------------- scenario setup
    card.setShown(true);
    await choose(mEntry);
    await wait(500);

    // 1. Music with everything
    result.controlsMusic = visibleControls();
    for (const k of ['shuffle', 'repeat', 'prev', 'play', 'next', 'mute', 'volume', 'timeline'])
        expect(result.controlsMusic.includes(k), `music shows ${k}`);
    expect(!result.controlsMusic.includes('back') && !result.controlsMusic.includes('footer'),
        'music has no jump buttons and no footer with one app');
    result.geometry = {root: box(card.actor)};
    for (const [n, a] of leaves())
        result.geometry[n] = box(a);
    result.geometry.head = box(card._head);
    result.geometry.info = box(card._info);
    result.geometry.controls = box(card._controls);
    result.geometry.middle = box(card._middle);
    result.geometry.left = box(card._left);
    result.geometry.right = box(card._right);
    await check('music');
    expect(cover.shown.length >= 2, 'the cover was shown');
    await crop('music');

    // tabular figures: every digit has the same width
    const probe = (text) => {
        card._elapsed.text = text;
        return card._elapsed.get_preferred_width(-1)[1];
    };
    const w1 = probe('1:11');
    const w0 = probe('0:00');
    const w8 = probe('8:88');
    result.digitWidths = [w1, w0, w8];
    expect(w1 === w0 && w0 === w8, 'time uses tabular figures');
    card._clockUpdate();

    // 2. Arabic title (verify mid-slide blur/skew/opacity, then settle)
    music.track = {...music.track, trackId: '/m/ar',
        title: 'ألف ليلة وليلة: الحلقة الأولى من الحكاية الطويلة',
        artist: 'فيروز', album: 'الأغاني'};
    music.emit('changed');
    await wait(200);
    const fullMidBlur = card._title.get_effect('hippocrene-text-blur')?.radius ?? 0;
    const fullMidTx = card._title.get_transform().get_value(3, 0);
    expect(card._textSlide !== null && card._textSlideTimeline.is_playing() &&
        card._title.opacity > 0 && card._title.opacity < 255 &&
        fullMidBlur > 0 && Math.abs(fullMidTx) > 0.5 &&
        card._title.text_direction === Clutter.TextDirection.RTL,
    `track change slides title with blur/skew and keeps RTL (op=${card._title.opacity}, blur=${fullMidBlur}, tx=${fullMidTx})`);
    await wait(950);
    expect(card._textSlide === null && !card._textSlideTimeline.is_playing() &&
        card._title.get_effect('hippocrene-text-blur') === null &&
        !card._title.child_transform_set &&
        card._title.opacity === 255 && card._subtitle.opacity === 255,
    `track slide settles cleanly (slide=${!!card._textSlide}, play=${card._textSlideTimeline.is_playing()}, ` +
        `blur=${!!card._title.get_effect('hippocrene-text-blur')}, ` +
        `txSet=${card._title.child_transform_set}, ` +
        `op=${card._title.opacity}/${card._subtitle.opacity})`);
    await check('arabic');
    result.arabicDirection = [card._title.text_direction, card._subtitle.text_direction];
    expect(card._title.text_direction === Clutter.TextDirection.RTL, 'arabic title is RTL');
    expect(card._subtitle.text_direction === Clutter.TextDirection.RTL, 'arabic subtitle is RTL');
    card._accent = null;
    card._applyAccent();
    await wait(60);
    expect(card._title.clutter_text.line_alignment === Pango.Alignment.RIGHT &&
        card._title.has_style_class_name('hippocrene-text-rtl') &&
        card._subtitle.clutter_text.line_alignment === Pango.Alignment.RIGHT &&
        card._subtitle.has_style_class_name('hippocrene-text-rtl'),
    'arabic title and subtitle stay right-aligned after accent style update');
    await crop('arabic');

    // Calm mode softens text slide blur; rapid skips never stack blur effects;
    // animations-off and hiding clean up immediately.
    card.setCalm(true);
    music.track = {...music.track, trackId: '/m/calm', title: 'Calm Slide Check'};
    music.emit('changed');
    await wait(200);
    expect(!card._title.has_style_class_name('hippocrene-text-rtl') &&
        card._title.clutter_text.line_alignment === Pango.Alignment.LEFT,
    'returning to an English title clears RTL alignment class');
    const calmMidBlur = card._title.get_effect('hippocrene-text-blur')?.radius ?? 99;
    expect(calmMidBlur > 0 && calmMidBlur < fullMidBlur,
        `calm softens text slide blur (${calmMidBlur} < ${fullMidBlur})`);
    card.setCalm(false);
    for (let i = 0; i < 8; i++) {
        music.track = {...music.track, trackId: `/m/rapid/${i}`, title: `Rapid ${i}`};
        music.emit('changed');
    }
    expect(card._title.get_effects().length <= 1,
        `rapid skips never stack blur effects (${card._title.get_effects().length})`);
    await wait(1000);
    expect(card._title.get_effects().length === 0 && !card._textSlideTimeline.is_playing(),
        'rapid skips settle cleanly with 0 blur effects');

    St.Settings.get().inhibit_animations();
    inhibited = true;
    music.track = {...music.track, trackId: '/m/noanim', title: 'No Anim Title'};
    music.emit('changed');
    await wait(60);
    expect(card._textSlide === null && card._title.get_effect('hippocrene-text-blur') === null &&
        card._title.opacity === 255, 'animations off suppresses text slide');
    St.Settings.get().uninhibit_animations();
    inhibited = false;

    music.track = {...music.track, trackId: '/m/hide_slide', title: 'Hide Mid Slide'};
    music.emit('changed');
    await wait(80);
    card.setShown(false);
    expect(card._textSlide === null && !card._textSlideTimeline.is_playing() &&
        card._title.get_effect('hippocrene-text-blur') === null &&
        card._title.opacity === 255, 'hiding mid-slide cleans up blur and stops timeline');
    card.setShown(true);
    await wait(200);

    // 3. A very long title
    music.track = {...music.track, trackId: '/m/long',
        title: 'The Extraordinarily Lengthy and Unreasonably Verbose Title of a Symphony ' +
            'That Goes On and On and On Without Ever Reaching Anything Like a Conclusion ' +
            'and Then Keeps Going For Several More Lines Besides',
        artist: 'A Very Patient Orchestra', album: 'Complete Works, Volume 12'};
    music.emit('changed');
    await wait(950);
    await check('long');
    const lines = card._title.clutter_text.get_layout().get_line_count();
    const titleBox = box(card._title);
    const tt = card._title.clutter_text;
    result.dbg = {wrap: tt.line_wrap, mode: tt.line_wrap_mode, ell: tt.ellipsize,
        single: tt.single_line_mode, pref: card._title.get_preferred_height(238),
        width: card._title.width, height: card._title.height, text: card._title.text.length};
    result.longTitle = {lines, height: Math.round(titleBox.h)};
    expect(titleBox.h < 3 * 40, 'the long title is at most three lines tall');
    await crop('long');

    // 4. Landscape video, back and forward 10 s
    mixer.streams[2].volume = 0.4;
    await choose(vEntry);
    await wait(950);
    result.controlsVideo = visibleControls();
    expect(result.controlsVideo.includes('back') && result.controlsVideo.includes('forward'),
        'the video shows jumps');
    expect(!result.controlsVideo.includes('prev') && !result.controlsVideo.includes('next') &&
        !result.controlsVideo.includes('shuffle'), 'the video shows no skips or shuffle');
    result.landscapeCover = [Math.round(box(card._coverBin).w), Math.round(box(card._coverBin).h)];
    expect(Math.round(result.landscapeCover[0]) === 184 * St.ThemeContext
        .get_for_stage(global.stage).scale_factor, 'landscape cover is 184 wide');
    await check('video');
    await crop('video');
    card._back.emit('clicked', 0);
    await wait(100);
    expect(video.seeks.some(s => s[0] === 'by' && s[1] === -10 * S), 'back 10 s seeks');

    // 5. A sound-only app
    await choose(sEntry);
    await wait(950);
    result.controlsSound = visibleControls();
    expect(result.controlsSound.join() === 'streamRow', `sound-only shows only the volume row (${result.controlsSound})`);
    expect(!card._cover.actor.visible && card._radial.actor.visible &&
        card._radial._timeline.is_playing() && card._radial._live === false,
    'sound-only shows gentle radial visual around icon with live mode off by default');
    card.setEnergy(true, [0.9, 0.5, 0.2]);
    expect(card._radial._live === true && card._radial._energy[0] > 0.85,
        'radial visual accepts live audio energy when active');
    card.setEnergy(false, [0, 0, 0]);
    expect(card._radial._live === false, 'radial visual returns to gentle mode when live stops');
    card.setCalm(true);
    expect(card._radial._calm === true, 'calm mode damps radial visual');
    card.setCalm(false);
    St.Settings.get().inhibit_animations();
    inhibited = true;
    await wait(60);
    expect(!card._radial._timeline.is_playing(), 'animations off stops radial visual timeline');
    St.Settings.get().uninhibit_animations();
    inhibited = false;
    await wait(60);
    expect(card._radial._timeline.is_playing(), 'radial visual resumes when animations re-enabled');
    card.setShown(false);
    expect(!card._radial._timeline.is_playing(), 'hiding stops radial visual');
    card.setShown(true);
    await wait(200);
    await check('sound', {centred: false});
    const sb = box(card._streamRow);
    expect(Math.abs(sb.w - (box(card.actor).w - 36 * St.ThemeContext
        .get_for_stage(global.stage).scale_factor)) < 2, 'the stream row is full width');
    await crop('sound');

    // 6. Paused
    music.track = {...music.track, trackId: '/m/1', title: 'Blue in Green',
        artist: 'Miles Davis', album: 'Kind of Blue'};
    music.status = 'Paused';
    await choose(mEntry);
    await wait(2500);
    result.controlsPaused = visibleControls();
    expect(card._play.accessible_name === 'Play', 'paused shows Play');
    await check('paused');
    await crop('paused');

    // --------------------------------------------------------- behaviours
    // Playing starts the loop and the second counter; pausing settles.
    music.status = 'Playing';
    music.emit('changed');
    await wait(600);
    repaints = 0;
    const seen = new Set();
    const t0 = GLib.get_monotonic_time();
    while (GLib.get_monotonic_time() - t0 < 3300000) {
        seen.add(card._elapsed.text);
        await wait(40);
    }
    result.secondsSeen = seen.size;
    expect(seen.size >= 3 && seen.size <= 5, `time label advances once a second (${seen.size})`);
    result.fpsPlaying = Math.round(repaints / 3.3);
    expect(result.fpsPlaying >= 20 && result.fpsPlaying <= 32,
        `the line redraws at about 30 fps (${result.fpsPlaying})`);

    music.status = 'Paused';
    music.emit('changed');
    await wait(3500);
    repaints = 0;
    const text = card._elapsed.text;
    await wait(2000);
    expect(repaints === 0, `no redraws once paused and settled (${repaints})`);
    expect(card._elapsed.text === text, 'the label does not change while paused');
    expect(!bar._timeline.is_playing() && card._tickId === 0, 'no timeline or timer while paused');

    // Animations off: flat line, no frames.
    music.status = 'Playing';
    music.emit('changed');
    await wait(800);
    St.Settings.get().inhibit_animations();
    inhibited = true;
    await wait(400);
    repaints = 0;
    await wait(1800);
    result.repaintsNoAnimation = repaints;
    expect(!bar._timeline.is_playing(), 'no timeline without animations');
    expect(bar._amp === 0, 'the line is flat without animations');
    expect(repaints <= 3, `at most a redraw a second without animations (${repaints})`);
    St.Settings.get().uninhibit_animations();
    inhibited = false;
    await wait(600);

    // Calm mode lowers the wave
    const full = bar._amp;
    card.setCalm(true);
    await wait(1500);
    result.waveAmplitude = [Math.round(full * 100) / 100, Math.round(bar._amp * 100) / 100];
    expect(bar._amp < full - 0.2 && bar._amp > 0, 'calm mode lowers the wave');
    card.setCalm(false);

    // Dragging does not seek until release.
    const fake = (x, button = 1) => ({
        get_coords: () => [x, 0], get_button: () => button,
        get_event_sequence: () => null, type: () => Clutter.EventType.BUTTON_PRESS,
    });
    const b = box(bar.actor);
    let requested = 0;
    const id = bar.connect('seek-requested', () => requested++);
    music.seeks = [];
    expect(bar._seekable, 'the bar is seekable');
    bar._onPress(fake(b.x + b.w * 0.5));
    expect(bar.dragging, 'a drag began');
    bar._onMotion(fake(b.x + b.w * 0.7));
    await wait(120);
    result.dragElapsed = card._elapsed.text;
    expect(card._elapsed.text !== '' && music.seeks.length === 0 && requested === 0,
        'nothing is sought during a drag');
    bar._onRelease();
    await wait(200);
    expect(requested === 1 && music.seeks.length === 1, 'the seek happens on release');
    expect(ripples.some(r => r[2] === 1), 'a ripple at the handle');

    // Cancel by revoked grab, by Escape and by a track change.
    music.seeks = [];
    requested = 0;
    bar._onPress(fake(b.x + b.w * 0.3));
    bar._onMotion(fake(b.x + b.w * 0.4));
    bar._grab?.dismiss();
    bar._endDrag(false);
    bar._onRelease();
    await wait(150);
    expect(!bar.dragging && requested === 0 && music.seeks.length === 0,
        'a cancelled grab never seeks');
    bar._onPress(fake(b.x + b.w * 0.3));
    bar._onKey({get_key_symbol: () => Clutter.KEY_Escape});
    bar._onRelease();
    await wait(100);
    expect(requested === 0 && music.seeks.length === 0, 'Escape cancels the drag');
    bar._onPress(fake(b.x + b.w * 0.3));
    music.track = {...music.track, trackId: '/m/other', title: 'Another one'};
    music.emit('changed');
    await wait(300);
    expect(!bar.dragging, 'a track change ends the drag');
    bar._onRelease();
    await wait(100);
    expect(requested === 0 && music.seeks.length === 0, 'a track change cancels the seek');
    bar.disconnect(id);

    // Keys: Left and Right are 5 s, Page keys 30 s, in time order.
    music.seeks = [];
    bar._onKey({get_key_symbol: () => Clutter.KEY_Left});
    bar._onKey({get_key_symbol: () => Clutter.KEY_Right});
    bar._onKey({get_key_symbol: () => Clutter.KEY_Page_Up});
    bar._onKey({get_key_symbol: () => Clutter.KEY_Page_Down});
    await wait(100);
    expect(JSON.stringify(music.seeks.map(s => s[1] / S)) === '[-5,5,30,-30]',
        `key steps (${JSON.stringify(music.seeks)})`);

    // Accessibility: St.GenericAccessible exposes Atk.Value + description text.
    const atk = bar.actor.get_accessible();
    const atkVal = atk.get_current_value();
    const atkDesc = atk.accessible_description;
    music.seeks = [];
    const atkSetOk = atk.set_current_value(0.5);
    await wait(100);
    result.seekBarAtk = {atkVal: typeof atkVal === 'number' ? Math.round(atkVal * 100) / 100 : atkVal,
        atkDesc, atkSetOk, seeksAfterSet: music.seeks.length};
    expect(typeof atkVal === 'number' && Number.isFinite(atkVal) && atkVal > 0 && atkVal <= 1 &&
        typeof atkDesc === 'string' && atkDesc.includes(' of ') &&
        atkSetOk === true && music.seeks.length === 1,
    `seekbar Atk.Value (${atkVal}, ${atkDesc}, set=${atkSetOk}, seeks=${music.seeks.length})`);

    // A player that cannot seek shows progress and ignores input.
    music.can = {...CAN, seek: false};
    music.emit('changed');
    await wait(300);
    music.seeks = [];
    bar._onPress(fake(b.x + b.w * 0.5));
    bar._onKey({get_key_symbol: () => Clutter.KEY_Right});
    expect(!bar.dragging && music.seeks.length === 0 && visible(card._timeline),
        'no input without seek support, progress still shown');
    music.can = {...CAN};
    music.emit('changed');
    await wait(200);

    // Unknown length hides the timeline.
    music.track = {...music.track, trackId: '/m/live', lengthUs: 0};
    music.emit('changed');
    await wait(300);
    expect(!visible(card._timeline), 'unknown length hides the timeline');
    music.track = {...music.track, trackId: '/m/1', lengthUs: 337 * S};
    music.emit('changed');
    await wait(300);

    // Controls: ripples, play/pause morph, ring pulse, and calls
    ripples.length = 0;
    const morphStart = card._playIcon.morph;
    card._play.emit('clicked', 0);
    await wait(80);
    const morphMid = card._playIcon.morph;
    expect(card._playRing.visible === true && card._playRing.opacity > 0 &&
        card._playRing.scale_x > 1 && card._playRingTimeline.is_playing(),
    `play button pulses an outward ring (visible=${card._playRing.visible}, opacity=${card._playRing.opacity}, scale=${card._playRing.scale_x})`);
    expect(morphMid !== morphStart, `play icon morphs smoothly (${morphStart} -> ${morphMid})`);
    await wait(120);
    card._play.emit('clicked', 0);
    await wait(100);
    result.ripples = ripples.map(r => r[2]);
    expect(ripples.length === 2 && ripples[0][2] === 0.55 && ripples[1][2] === 1,
        `play/pause ripples (${result.ripples})`);
    await wait(700);
    expect(!card._playRing.visible && card._playRing.opacity === 0 &&
        !card._playRingTimeline.is_playing() && !card._playIcon._timeline.is_playing() &&
        card._playIcon.morph === 1, 'play morph and ring settle to 0 fps');

    // Animations off snaps PlayIcon immediately and suppresses ring pulse.
    St.Settings.get().inhibit_animations();
    inhibited = true;
    card._play.emit('clicked', 0);
    await wait(60);
    expect(card._playIcon.morph === 0 && !card._playIcon._timeline.is_playing() &&
        !card._playRing.visible && !card._playRingTimeline.is_playing(),
    'animations off snaps play icon without ring');
    St.Settings.get().uninhibit_animations();
    inhibited = false;
    card._play.emit('clicked', 0);
    await wait(600);

    // 3D Cover Tilt & Throw-to-Skip
    const cb = box(card._coverBin);
    const ptrEvt = (x, y, button = Clutter.BUTTON_PRIMARY,
        state = Clutter.ModifierType.BUTTON1_MASK) => ({
        get_coords: () => [x, y],
        get_button: () => button,
        get_state: () => state,
        get_event_sequence: () => null,
    });
    const touchEvt = (type, x, y, slot = 1) => ({
        type: () => type,
        get_coords: () => [x, y],
        get_event_sequence: () => ({get_slot: () => slot}),
    });
    card._onCoverMotion(ptrEvt(cb.x + cb.w * 0.9, cb.y + cb.h * 0.1, Clutter.BUTTON_PRIMARY, 0));
    const fullRotX = card._coverTilt.rotation_angle_x;
    const fullRotY = card._coverTilt.rotation_angle_y;
    expect(fullRotX > 3 && fullRotY > 3, `hover tilts cover towards pointer (${fullRotX}, ${fullRotY})`);
    card.setCalm(true);
    card._onCoverMotion(ptrEvt(cb.x + cb.w * 0.9, cb.y + cb.h * 0.1, Clutter.BUTTON_PRIMARY, 0));
    expect(Math.abs(card._coverTilt.rotation_angle_y) < Math.abs(fullRotY), 'calm softens cover tilt');
    card.setCalm(false);
    card._resetCoverTransform(false);
    expect(card._coverTilt.rotation_angle_y === 0 && card._coverTilt.rotation_angle_x === 0,
        'cover tilt resets cleanly');

    // Short press-release (< slop) propagates and does not drag or skip.
    music.calls = [];
    const shortPressProp = card._onCoverPress(ptrEvt(cb.x + 50, cb.y + 50));
    const shortMoveProp = card._onCoverMotion(ptrEvt(cb.x + 53, cb.y + 50));
    const shortRelProp = card._onCoverRelease(ptrEvt(cb.x + 53, cb.y + 50));
    expect(shortPressProp === Clutter.EVENT_PROPAGATE &&
        shortMoveProp === Clutter.EVENT_PROPAGATE &&
        shortRelProp === Clutter.EVENT_PROPAGATE &&
        music.calls.length === 0, 'small press never starts drag or blocks clicks');

    // Stale press cleared when motion occurs without BUTTON1_MASK.
    card._onCoverPress(ptrEvt(cb.x + 50, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 120, cb.y + 50, Clutter.BUTTON_PRIMARY, 0));
    expect(card._coverPress === null && card._coverDrag === null,
        'unpressed motion clears stale cover press without starting drag');

    // Throw left skips next; elastic return restores translation_x = 0.
    ripples.length = 0;
    card._onCoverPress(ptrEvt(cb.x + 100, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 85, cb.y + 50));
    expect(card._coverDrag !== null && card._coverTilt.translation_x < 0, 'cover tracks left throw');
    card._onCoverMotion(ptrEvt(cb.x + 30, cb.y + 50));
    card._onCoverRelease(ptrEvt(cb.x + 30, cb.y + 50));
    await wait(700);
    expect(music.calls.at(-1) === 'next' && ripples.some(r => r[2] === 1) &&
        Math.abs(card._coverTilt.translation_x) < 0.5,
    `throw left skips next and springs back (${music.calls}, tx=${card._coverTilt.translation_x})`);

    // Throw right skips previous even on RTL Arabic title (RTL-independent).
    music.track = {...music.track, trackId: '/m/ar_throw', title: 'ألف ليلة وليلة'};
    music.emit('changed');
    await wait(250);
    music.calls = [];
    card._onCoverPress(ptrEvt(cb.x + 20, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 80, cb.y + 50));
    card._onCoverRelease(ptrEvt(cb.x + 80, cb.y + 50));
    await wait(700);
    expect(card._title.text_direction === Clutter.TextDirection.RTL &&
        music.calls.at(-1) === 'previous',
    'throw right skips previous regardless of RTL text direction');
    music.track = {...music.track, trackId: '/m/1', title: 'Blue in Green'};
    music.emit('changed');
    await wait(250);

    // Touch throw skips; Escape, grab loss, and track change cancel without skipping.
    music.calls = [];
    card._onCoverTouch(touchEvt(Clutter.EventType.TOUCH_BEGIN, cb.x + 100, cb.y + 50, 7));
    card._onCoverTouch(touchEvt(Clutter.EventType.TOUCH_UPDATE, cb.x + 30, cb.y + 50, 7));
    card._onCoverTouch(touchEvt(Clutter.EventType.TOUCH_END, cb.x + 30, cb.y + 50, 7));
    await wait(700);
    expect(music.calls.at(-1) === 'next', 'touch throw skips next');

    music.calls = [];
    card._onCoverPress(ptrEvt(cb.x + 100, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 30, cb.y + 50));
    card._onCoverKey({get_key_symbol: () => Clutter.KEY_Escape});
    card._onCoverRelease(ptrEvt(cb.x + 30, cb.y + 50));
    card._onCoverPress(ptrEvt(cb.x + 100, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 30, cb.y + 50));
    card._endCoverDrag(false);
    card._onCoverRelease(ptrEvt(cb.x + 30, cb.y + 50));
    card._onCoverPress(ptrEvt(cb.x + 100, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 30, cb.y + 50));
    music.track = {...music.track, trackId: '/m/cancel', title: 'Cancelled'};
    music.emit('changed');
    await wait(700);
    expect(music.calls.length === 0 && card._coverDrag === null &&
        Math.abs(card._coverTilt.translation_x) < 0.5,
    'Escape, grab cancel, and track change cancel cover throw');
    music.track = {...music.track, trackId: '/m/1', title: 'Blue in Green'};
    music.emit('changed');
    await wait(250);

    // Disabled when app cannot skip.
    music.can = {...CAN, next: false, previous: false};
    music.emit('changed');
    await wait(250);
    music.calls = [];
    card._onCoverPress(ptrEvt(cb.x + 100, cb.y + 50));
    card._onCoverMotion(ptrEvt(cb.x + 20, cb.y + 50));
    card._onCoverRelease(ptrEvt(cb.x + 20, cb.y + 50));
    expect(!card._canThrow() && music.calls.length === 0, 'throw disabled when app cannot skip');
    music.can = {...CAN};
    music.emit('changed');
    await wait(250);
    card._next.emit('clicked', 0);
    expect(ripples.at(-1)[2] === 0.8, 'skip ripple');
    expect(card._shuffle.accessible_name && card._repeat.accessible_name, 'toggle names');
    card._repeat.emit('clicked', 0);
    await wait(200);
    expect(music.loop === 'Playlist', 'repeat cycles');
    card._repeat.emit('clicked', 0);
    await wait(200);
    expect(card._repeat.child.icon_name === 'media-playlist-repeat-song-symbolic',
        'repeat one has its own icon');
    expect(card._repeat.checked, 'repeat is shown as on');

    // Volume: dragging the slider moves every stream and no more than 30 a second.
    mixer.volumes = [];
    for (let i = 1; i <= 20; i++) {
        card._volume.value = i / 20;
        await wait(10);
    }
    await wait(150);
    expect(mixer.volumes.at(-1)?.[1] === 1, 'the final volume is sent');
    expect(mixer.volumes.length <= 2 * 8, `volume pushes are limited (${mixer.volumes.length})`);

    // 7. Drawer with three apps
    await choose(mEntry, [mEntry, vEntry, sEntry]);
    music.status = 'Playing';
    music.emit('changed');
    await wait(300);
    expect(visible(card._footer) && card._footerLabel.text === '3 apps',
        `the footer says 3 apps (${card._footerLabel.text})`);
    expect(card._rows.size === 0, 'no rows are built while the drawer is closed');
    const before = card.actor.get_preferred_height(-1)[1];
    card._footer.emit('clicked', 0);
    await wait(150);
    result.drawerMid = Math.round(card.actor.height - before);
    await wait(1200);
    expect(card._rows.size === 3, 'one row per app');
    await check('drawer');
    await crop('drawer');
    expect(card.actor.get_preferred_height(-1)[1] > before + 100, 'the card grew');
    expect(resizes > 3, `resized was emitted (${resizes})`);
    const row = card._rows.get('media:music');
    expect(row.button.checked, 'the active row is marked');
    const sliderBefore = row.slider;
    // A change in one app updates by key and keeps sliders.
    mixer.streams[2].volume = 0.9;
    mixer.emit('changed');
    sources.emit('changed');
    await wait(200);
    expect(card._rows.get('media:music').slider === sliderBefore, 'rows are updated, not rebuilt');
    expect(card._rows.get('media:video').slider.value > 0.85, 'a row follows its stream');
    // A slider being dragged is left alone.
    const dragged = card._rows.get('media:video');
    dragged.slider.dragging = true;
    const index = card._drawerBox.get_children().indexOf(dragged.actor);
    sources.entries = [sEntry, vEntry, mEntry];
    sources.emit('changed');
    await wait(100);
    expect(card._drawerBox.get_children().indexOf(dragged.actor) === index &&
        card._rows.get('media:video').slider === dragged.slider, 'a dragged slider is not moved');
    dragged.slider.dragging = false;
    sources.entries = [mEntry, vEntry, sEntry];
    sources.emit('changed');
    await wait(100);
    // Choosing an app makes it active.
    ripples.length = 0;
    card._rows.get('stream:app:game').button.emit('clicked', 0);
    await wait(400);
    expect(model.entry?.key === 'stream:app:game', 'choosing a row selects the source');
    expect(card._rows.get('stream:app:game').button.checked, 'the new active row is marked');
    expect(ripples.length === 1 && ripples[0][2] === 1, 'choosing emits a ripple');

    // Audio volume & drawer layout checks: multi-row VolumeWriter isolation, single-line & RTL drawer labels.
    expect(card._subtitle.clutter_text.single_line_mode === true, 'subtitle is single-line');
    expect(card._appName.clutter_text.single_line_mode === true, 'appName is single-line');

    // Moving row A then row B within 33 ms must flush row A to row A's streams, not row B's.
    mixer.volumes = [];
    const rMusic = card._rows.get('media:music');
    const rVideo = card._rows.get('media:video');
    rMusic.slider.value = 0.25;
    rMusic.slider.value = 0.35;
    rVideo.slider.value = 0.75;
    rVideo.slider.value = 0.85;
    await wait(100);
    const stream1Last = mixer.volumes.filter(([id]) => id === 1).at(-1)?.[1];
    const stream3Last = mixer.volumes.filter(([id]) => id === 3).at(-1)?.[1];
    expect(Math.abs((stream1Last ?? -1) - 0.35) < 1e-6 && Math.abs((stream3Last ?? -1) - 0.85) < 1e-6,
        `multi-row volume writer kept rows separate (${stream1Last}, ${stream3Last})`);

    // Arabic app name in the drawer uses RTL direction and alignment.
    const arEntry = {key: 'stream:app:ar', name: 'مشغل الصوت', appId: 'ar',
        kind: 'stream', playerId: null, streamIds: [], playing: false};
    await choose(mEntry, [mEntry, arEntry]);
    await wait(200);
    const arRow = card._rows.get('stream:app:ar');
    expect(arRow?.label.text_direction === Clutter.TextDirection.RTL &&
        arRow?.label.clutter_text.single_line_mode === true, 'drawer row RTL and single-line');
    await choose(mEntry, [mEntry, vEntry, sEntry]);

    // Unplayable play button cannot take keyboard focus.
    music.can = {...CAN, play: false, pause: false};
    music.status = 'Paused';
    music.emit('changed');
    await wait(250);
    expect(card._play.reactive === false && card._play.can_focus === false,
        'unplayable play button drops focusability');
    music.can = {...CAN};
    music.emit('changed');
    await wait(250);

    // Close and verify rapid close -> open -> close does not stack notify::height handlers.
    card._footer.emit('clicked', 0);
    await wait(60);
    card._footer.emit('clicked', 0);
    await wait(60);
    card._footer.emit('clicked', 0);
    await wait(60);
    card._footer.emit('clicked', 0);
    await wait(60);
    const origEmitResized = card._emitResized.bind(card);
    let emitCalls = 0;
    card._emitResized = () => {
        emitCalls++;
        origEmitResized();
    };
    card._drawer.remove_all_transitions();
    card._drawer.set_height(50);
    emitCalls = 0;
    card._drawer.set_height(90);
    card._emitResized = origEmitResized;
    expect(emitCalls === 1, `exactly one notify::height handler after rapid toggle (${emitCalls})`);
    card._footer.emit('clicked', 0);
    await wait(900);
    expect(card._rows.size === 0 && !card._drawer.visible, 'the drawer closes and drops its rows');

    // setShown(false) stops everything
    await choose(mEntry, [mEntry, vEntry, sEntry]);
    card._footer.emit('clicked', 0);
    await wait(900);
    card.setShown(false);
    await wait(300);
    expect(card._rows.size === 0 && !card._open, 'hiding closes the drawer');
    repaints = 0;
    const text2 = card._elapsed.text;
    await wait(2200);
    expect(repaints === 0, `no redraws while hidden (${repaints})`);
    expect(card._elapsed.text === text2 && card._tickId === 0 && !bar._timeline.is_playing(),
        'no timers while hidden');

    // Many switches while hidden and shown, then destroy twice.
    card.setShown(true);
    for (let i = 0; i < 50; i++) {
        const e = [mEntry, vEntry, sEntry][i % 3];
        sources.entries = i % 5 ? [mEntry, vEntry, sEntry] : [e];
        sources.active = e;
        sources.emit('changed');
        if (i % 7 === 0)
            await wait(30);
    }
    await wait(950);
    layout('after switches', false);
        // Trigger a track slide right before destroy to verify mid-animation destroy.
        music.track = {...music.track, trackId: '/m/destroy_slide', title: 'Destroy Mid Slide'};
        sources.entries = [mEntry];
        sources.active = mEntry;
        sources.emit('changed');
        await wait(60);
        card.destroy();
        card.destroy();
        card.setCalm(true);
        card = null;
        model.destroy();
        model = null;
        await wait(500);
        expect(cover.destroyed >= 1, 'the cover was destroyed');
        return result;
    } finally {
        if (inhibited)
            St.Settings.get().uninhibit_animations();
        card?.destroy();
        model?.destroy();
        holder?.destroy();
        backdrop?.destroy();
        theme.unload_stylesheet(sheet);
    }
}
