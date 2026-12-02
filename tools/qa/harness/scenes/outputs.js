// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Audio output chip and inline switcher inside Card: displays active output,
// opens output list when tapped, switches default output through Mixer/Gvc,
// hides chevron for a single output, and hides cleanly when missing.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gvc from 'gi://Gvc';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {Card} from '../lib/card.js';
import {Mixer} from '../lib/mixer.js';
import {NowPlaying} from '../lib/nowPlaying.js';

const S = 1e6;
const CARD_X = 740;
const CARD_Y = 40;
const CAN = {play: true, pause: true, next: true, previous: true, seek: true,
    raise: true, control: true};

class FakeCover {
    constructor({size, radius}) {
        this.actor = new St.Widget({
            style: `background-color: #1e4b59; border-radius: ${radius}px;`,
        });
        this.actor.set_size(size, size);
    }

    show() {}
    setPlaying() {}
    setSize(w, h) {
        this.actor.set_size(w, h);
    }

    destroy() {}
}

class FakePlayer extends EventEmitter {
    constructor() {
        super();
        this.id = 'org.mpris.MediaPlayer2.qa';
        this.identity = 'Music';
        this.desktopEntry = '';
        this.status = 'Playing';
        this.track = {trackId: '/1', title: 'Midnight Harbour', artist: 'Coast',
            album: '', artUrl: '', url: '', lengthUs: 200 * S};
        this.can = {...CAN};
        this.shuffle = false;
        this.loop = 'None';
    }

    async getPosition() {
        return 60 * S;
    }

    async playPause() {
        return true;
    }
}

class FakeSources extends EventEmitter {
    constructor(player) {
        super();
        this.player = player;
        this.active = {key: 'media:qa', name: 'Music', appId: '', kind: 'media',
            playerId: player.id, streamIds: [1], playing: true};
        this.entries = [this.active];
    }

    playerFor(entry) {
        return entry?.key === this.active.key ? this.player : null;
    }
}

class FakeUIDevice {
    constructor(id, {description, origin = '', iconName = 'audio-card',
        portName = '', streamId = 0} = {}) {
        this.id = id;
        this.description = description;
        this.origin = origin;
        this.icon_name = iconName;
        this.port_name = portName;
        this.port_available = true;
        this.stream_id = streamId;
    }

    get_id() {
        return this.id;
    }

    get_description() {
        return this.description;
    }

    get_origin() {
        return this.origin;
    }

    get_icon_name() {
        return this.icon_name;
    }

    get_port() {
        return this.port_name;
    }

    get_stream_id() {
        return this.stream_id;
    }

    get_gicon() {
        return new Gio.ThemedIcon({name: this.icon_name});
    }
}

class FakeSink extends EventEmitter {
    constructor(id, formFactor = 'internal', port = '') {
        super();
        this.id = id;
        this.state = Gvc.MixerStreamState.RUNNING;
        this.form_factor = formFactor;
        this.port = port;
    }

    get_id() {
        return this.id;
    }
}

class FakeControl extends EventEmitter {
    constructor() {
        super();
        this.state = Gvc.MixerControlState.READY;
        this.sinkA = new FakeSink(10, 'internal', 'analog-output-speaker');
        this.sinkB = new FakeSink(11, 'headset', 'headset-output');
        this.sink = this.sinkB;
        this.sinks = [this.sinkA, this.sinkB];
        this.uiOutputs = new Map([
            [1, new FakeUIDevice(1, {
                description: 'Speakers',
                origin: 'Built-in Audio',
                iconName: 'audio-speakers',
                streamId: 10,
            })],
            [2, new FakeUIDevice(2, {
                description: 'soundcore P40i',
                origin: '',
                iconName: 'audio-headset-bluetooth',
                portName: 'headset-output',
                streamId: 11,
            })],
        ]);
        this.activeOutputId = 2;
        this.changeCalls = [];
        const stream = {
            id: 1,
            name: 'Music',
            application_id: '',
            icon_name: 'audio-x-generic',
            volume: 45000,
            is_muted: false,
            is_event_stream: false,
            get_id: () => 1,
            get_application_id: () => '',
            connect: () => 1,
            disconnect: () => {},
        };
        this.streams = [stream];
    }

    get_state() {
        return this.state;
    }

    get_vol_max_norm() {
        return 65536;
    }

    get_sink_inputs() {
        return this.streams;
    }

    get_sinks() {
        return [...this.sinks];
    }

    get_default_sink() {
        return this.sink;
    }

    lookup_output_id(id) {
        return this.uiOutputs.get(id) ?? null;
    }

    lookup_device_from_stream(stream) {
        const sid = stream?.get_id?.() ?? stream?.id;
        for (const d of this.uiOutputs.values()) {
            if (d.stream_id === sid)
                return d;
        }
        return null;
    }

    get_stream_from_device(dev) {
        return this.sinks.find(s => s.id === dev?.stream_id) ?? null;
    }

    change_output(dev) {
        this.changeCalls.push(dev.get_id());
        this.activeOutputId = dev.get_id();
        this.sink = this.get_stream_from_device(dev);
        this.emit('active-output-update', dev.get_id());
        this.emit('default-sink-changed', this.sink?.id ?? 0);
    }
}

export default async function ({wait, shot}) {
    const result = {failed: []};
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
    let mixer = null;
    let model = null;
    let card = null;
    try {
        backdrop = new St.Widget({
            style: 'background-color: #171a21; border-radius: 30px;',
            x: CARD_X, y: CARD_Y, width: 440, height: 420,
        });
        Main.layoutManager.uiGroup.add_child(backdrop);
        holder = new St.Widget({layout_manager: new Clutter.FixedLayout()});
        holder.set_position(CARD_X, CARD_Y);
        Main.layoutManager.uiGroup.add_child(holder);

        const control = new FakeControl();
        mixer = new Mixer({control});
        const player = new FakePlayer();
        const sources = new FakeSources(player);
        model = new NowPlaying({sources, mixer, artwork: null});
        card = new Card({model, sources, mixer, makeCover: o => new FakeCover(o)});
        holder.add_child(card.actor);
        card.setShown(true);
        await wait(250);
        const chipH = Math.ceil(card.actor.height);
        backdrop.set_height(Math.max(420, chipH));

        const rowBox = a => {
            const [x, y] = a.get_transformed_position();
            const [w, h] = a.get_transformed_size();
            return {x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h)};
        };
        expect(card._outputRow?.visible === true && card._outputLabel?.text === 'soundcore P40i',
            `shows active Bluetooth earbuds in chip (vis=${card._outputRow?.visible}, label=${card._outputLabel?.text})`);
        expect(card._outputChevron?.visible === true, 'shows chevron when multiple outputs exist');
        expect(chipH > 200 && chipH < 520,
            `closed-drawer card height stays compact (${chipH}, root=${JSON.stringify(rowBox(card.actor))}, row=${JSON.stringify(rowBox(card._outputRow))}, btn=${JSON.stringify(rowBox(card._outputButton))})`);
        await shot('outputs-chip');

        // Tap output chip to open output list
        card._outputButton.emit('clicked', 1);
        await wait(500);
        const openH = Math.ceil(card.actor.height);
        backdrop.set_height(Math.max(420, openH));
        expect(card._outputOpen === true && card._outputRows?.size === 2,
            `tapping output chip opens 2-item list (open=${card._outputOpen}, rows=${card._outputRows?.size})`);
        expect(openH > chipH && openH < 700,
            `open picker expands card cleanly (chipH=${chipH}, openH=${openH}, drawer=${JSON.stringify(rowBox(card._outputDrawer))})`);
        await shot('outputs-picker');

        // Pick Speakers
        const speakersRow = card._outputRows.get(1);
        speakersRow?.button.emit('clicked', 1);
        await wait(500);
        backdrop.set_height(Math.max(420, Math.ceil(card.actor.height)));
        expect(control.changeCalls.length === 1 && control.changeCalls[0] === 1 &&
            card._outputOpen === false && card._outputLabel?.text === 'Speakers',
        `choosing Speakers switches output and updates chip (calls=${JSON.stringify(control.changeCalls)}, label=${card._outputLabel?.text})`);
        await shot('outputs-switched');

        // Hot-unplug Bluetooth -> single output hides chevron
        control.uiOutputs.delete(2);
        control.sinks = [control.sinkA];
        control.emit('output-removed', 2);
        await wait(200);
        expect(card._outputRow?.visible === true && card._outputChevron?.visible === false &&
            card._outputButton?.reactive === false,
        'single remaining output hides chevron and disables picker');

        // Missing default / no outputs -> hides output row cleanly
        control.uiOutputs.delete(1);
        control.sinks = [];
        control.sink = null;
        control.activeOutputId = null;
        control.emit('output-removed', 1);
        control.emit('default-sink-changed', 0);
        await wait(200);
        expect(card._outputRow?.visible === false, 'missing output hides output row cleanly');

        return result;
    } finally {
        card?.destroy();
        model?.destroy();
        mixer?.destroy();
        holder?.destroy();
        backdrop?.destroy();
        theme.unload_stylesheet(sheet);
    }
}
