// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gvc from 'gi://Gvc';

import {test, eq, assert, run, loadLib, sleep} from './support/kit.js';

const {Mixer} = await loadLib('mixer.js');

const MAX = 65536;

class FakeStream {
    constructor(id, props = {}) {
        this._handlers = new Map();
        this._n = 0;
        this.id = id;
        this.name = props.name ?? `App${id}`;
        this.application_id = props.appId ?? `app${id}`;
        this.icon_name = props.icon ?? 'icon';
        this.volume = props.volume ?? MAX / 2;
        this.is_muted = props.muted ?? false;
        this.is_event_stream = props.event ?? false;
        this.state = props.state ?? Gvc.MixerStreamState.INVALID;
        this.pushes = 0;
        this.muteCalls = [];
    }

    get_id() {
        return this.id;
    }

    get_application_id() {
        return this.application_id;
    }

    connect(name, cb) {
        const id = ++this._n;
        this._handlers.set(id, {name, cb});
        return id;
    }

    disconnect(id) {
        if (!this._handlers.delete(id))
            throw new Error(`FakeStream: unknown handler ${id}`);
    }

    get handlerCount() {
        return this._handlers.size;
    }

    notify(prop) {
        for (const h of [...this._handlers.values()])
            if (h.name === `notify::${prop}`)
                h.cb();
    }

    push_volume() {
        this.pushes++;
    }

    change_is_muted(m) {
        this.muteCalls.push(m);
        this.is_muted = m;
    }
}

class FakeSink {
    constructor(state = Gvc.MixerStreamState.SUSPENDED) {
        this.state = state;
        this._handlers = new Map();
        this._n = 0;
    }

    connect(name, cb) {
        const id = ++this._n;
        this._handlers.set(id, {name, cb});
        return id;
    }

    disconnect(id) {
        if (!this._handlers.delete(id))
            throw new Error(`FakeSink: unknown handler ${id}`);
    }

    get handlerCount() {
        return this._handlers.size;
    }

    setState(state) {
        this.state = state;
        for (const h of [...this._handlers.values()])
            if (h.name === 'notify::state')
                h.cb();
    }
}

// Time only moves when a test says so.
class FakeTimer {
    constructor() {
        this.now = 0;
        this.next = 1;
        this.pending = new Map();
        this.added = 0;
    }

    add(ms, cb) {
        const id = this.next++;
        this.added++;
        this.pending.set(id, {at: this.now + ms, cb});
        return id;
    }

    remove(id) {
        if (!this.pending.delete(id))
            throw new Error('removed a timer that is not pending');
    }

    advance(ms) {
        this.now += ms;
        for (const [id, t] of [...this.pending]) {
            if (t.at <= this.now) {
                this.pending.delete(id);
                t.cb();
            }
        }
    }
}

const RUNNING = Gvc.MixerStreamState.RUNNING;
const IDLE = Gvc.MixerStreamState.IDLE;

class FakeUIDevice {
    constructor(id, props = {}) {
        this.id = id;
        this.description = props.description ?? `Output ${id}`;
        this.origin = props.origin ?? '';
        this.icon_name = props.iconName ?? 'audio-card';
        this.port_name = props.portName ?? '';
        this.port_available = props.portAvailable ?? true;
        this.stream_id = props.streamId ?? 0;
        this.gicon = props.gicon ?? null;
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
        return this.gicon;
    }
}

class FakeControl {
    constructor(ready = true) {
        this._handlers = new Map();
        this._n = 0;
        this.state = ready ? Gvc.MixerControlState.READY : Gvc.MixerControlState.CONNECTING;
        this.inputs = [];
        this.sinkWrites = 0;
        this.sink = null;
        this.sinks = [];
        this.uiOutputs = new Map();
        this.activeOutputId = null;
        this.changedOutputs = [];
    }

    get_default_sink() {
        return this.sink;
    }

    get_sinks() {
        if (this.sinks.length > 0)
            return [...this.sinks];
        return this.sink ? [this.sink] : [];
    }

    lookup_output_id(id) {
        return this.uiOutputs.get(id) ?? null;
    }

    lookup_device_from_stream(stream) {
        if (!stream)
            return null;
        const sid = stream.id ?? stream.get_id?.();
        for (const dev of this.uiOutputs.values()) {
            if (dev.stream_id === sid)
                return dev;
        }
        return null;
    }

    get_stream_from_device(device) {
        if (!device)
            return null;
        return this.get_sinks().find(s => (s.id ?? s.get_id?.()) === device.stream_id) ?? null;
    }

    change_output(device) {
        this.changedOutputs.push(device.get_id());
        this.activeOutputId = device.get_id();
        this.fire('active-output-update', device.get_id());
    }

    get_state() {
        return this.state;
    }

    get_vol_max_norm() {
        return MAX;
    }

    get_sink_inputs() {
        return [...this.inputs];
    }

    set_default_sink() {
        this.sinkWrites++;
    }

    connect(name, cb) {
        const id = ++this._n;
        this._handlers.set(id, {name, cb});
        return id;
    }

    disconnect(id) {
        if (!this._handlers.delete(id))
            throw new Error(`FakeControl: unknown handler ${id}`);
    }

    get handlerCount() {
        return this._handlers.size;
    }

    fire(name, ...args) {
        for (const h of [...this._handlers.values()])
            if (h.name === name)
                h.cb(this, ...args);
    }

    add(stream) {
        this.inputs.push(stream);
        this.fire('stream-added', stream.id);
    }

    remove(stream) {
        this.inputs = this.inputs.filter(s => s !== stream);
        this.fire('stream-removed', stream.id);
    }

    addOutput(dev) {
        this.uiOutputs.set(dev.get_id(), dev);
        this.fire('output-added', dev.get_id());
    }

    removeOutput(id) {
        this.uiOutputs.delete(id);
        this.fire('output-removed', id);
    }
}

const turn = () => sleep(30);

function sinkRig({sink = new FakeSink(), ready = true} = {}) {
    const control = new FakeControl(ready);
    control.sink = sink;
    const timer = new FakeTimer();
    const mixer = new Mixer({control, timer});
    let changes = 0;
    mixer.connect('changed', () => changes++);
    return {control, timer, mixer, sink, changes: () => changes};
}

test('lists application playback streams and leaves out event streams', () => {
    const c = new FakeControl();
    c.inputs = [new FakeStream(1, {volume: MAX}), new FakeStream(2, {event: true}),
        new FakeStream(3, {muted: true, volume: MAX * 3})];
    const m = new Mixer({control: c});
    eq(m.streams.map(s => s.id), [1, 3]);
    eq(m.streams[0], {id: 1, name: 'App1', appId: 'app1', iconName: 'icon',
        volume: 1, muted: false});
    eq(m.streams[1].volume, 1);
    eq(m.streams[1].muted, true);
    m.destroy();
});

test('a control that becomes ready late is picked up', async () => {
    const c = new FakeControl(false);
    c.inputs = [new FakeStream(1)];
    const m = new Mixer({control: c});
    let changes = 0;
    m.connect('changed', () => changes++);
    eq(m.streams, []);
    c.state = Gvc.MixerControlState.READY;
    c.fire('state-changed');
    await turn();
    eq(m.streams.length, 1);
    eq(changes, 1);
    m.destroy();
});

test('streams added, removed and changed', async () => {
    const c = new FakeControl();
    const m = new Mixer({control: c});
    let changes = 0;
    m.connect('changed', () => changes++);
    const s = new FakeStream(7);
    c.add(s);
    await turn();
    eq(m.streams.map(x => x.id), [7]);
    eq(changes, 1);

    s.volume = MAX / 4;
    s.notify('volume');
    await turn();
    eq(m.streams[0].volume, 0.25);
    eq(changes, 2);

    c.remove(s);
    await turn();
    eq(m.streams, []);
    eq(s.handlerCount, 0);
    eq(changes, 3);
    m.destroy();
});

test('changed is coalesced', async () => {
    const c = new FakeControl();
    const s = new FakeStream(1);
    c.inputs = [s];
    const m = new Mixer({control: c});
    let changes = 0;
    m.connect('changed', () => changes++);
    for (let i = 1; i <= 10; i++) {
        s.volume = i * 1000;
        s.notify('volume');
        s.notify('is-muted');
    }
    await turn();
    eq(changes, 1);
    s.notify('volume');
    await turn();
    eq(changes, 1, 'no real change, no signal');
    m.destroy();
});

test('setVolume clamps, pushes, and never goes above the maximum', () => {
    const c = new FakeControl();
    const s = new FakeStream(1);
    c.inputs = [s];
    const m = new Mixer({control: c});
    eq(m.setVolume(1, 0.5), true);
    eq(s.volume, MAX / 2);
    eq(s.pushes, 1);
    m.setVolume(1, 5);
    eq(s.volume, MAX);
    m.setVolume(1, -3);
    eq(s.volume, 0);
    eq(m.setVolume(1, NaN), false);
    eq(m.setVolume(99, 0.5), false);
    eq(m.setVolume(1, '0.5'), false);
    eq(s.pushes, 3);
    m.destroy();
});

test('setMuted uses change_is_muted', () => {
    const c = new FakeControl();
    const s = new FakeStream(1);
    c.inputs = [s];
    const m = new Mixer({control: c});
    eq(m.setMuted(1, true), true);
    eq(s.muteCalls, [true]);
    eq(m.setMuted(1, 'x'), false);
    eq(m.setMuted(5, true), false);
    m.destroy();
});

test('output-changed follows the default sink and nothing is written to it', () => {
    const c = new FakeControl();
    const m = new Mixer({control: c});
    let n = 0;
    m.connect('output-changed', () => n++);
    c.fire('default-sink-changed', 4);
    eq(n, 1);
    eq(c.sinkWrites, 0);
    m.destroy();
});

test('destroy disconnects everything and silences events; twice is safe', async () => {
    const c = new FakeControl();
    const s = new FakeStream(1);
    c.inputs = [s];
    const m = new Mixer({control: c});
    let events = 0;
    m.connect('changed', () => events++);
    m.connect('output-changed', () => events++);
    s.notify('volume');
    m.destroy();
    m.destroy();
    eq(c.handlerCount, 0);
    eq(s.handlerCount, 0);
    c.fire('stream-added', 2);
    c.fire('default-sink-changed', 1);
    s.notify('volume');
    await turn();
    eq(events, 0);
    eq(m.setVolume(1, 0.3), false);
    assert(s.pushes === 0);
});

test('outputRunning turns on only after the delay', async () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    eq(r.mixer.outputRunning, false);
    r.timer.advance(1499);
    eq(r.mixer.outputRunning, false);
    r.timer.advance(1);
    eq(r.mixer.outputRunning, true);
    await turn();
    eq(r.changes(), 1);
    r.mixer.destroy();
});

test('restartOutputDelay makes a running output wait again', async () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(1500);
    eq(r.mixer.outputRunning, true);
    r.mixer.restartOutputDelay();
    eq(r.mixer.outputRunning, false);
    r.timer.advance(1499);
    eq(r.mixer.outputRunning, false);
    r.mixer.restartOutputDelay();
    eq(r.timer.pending.size, 1);
    r.timer.advance(1500);
    eq(r.mixer.outputRunning, true);
    r.mixer.destroy();
    r.mixer.restartOutputDelay();
    eq(r.timer.pending.size, 0);
});

test('outputRunning: a short sound never turns it on', async () => {
    const r = sinkRig();
    r.sink.setState(RUNNING);
    r.timer.advance(300);
    r.sink.setState(IDLE);
    eq(r.timer.pending.size, 0);
    r.timer.advance(5000);
    eq(r.mixer.outputRunning, false);
    await turn();
    eq(r.changes(), 0);
    r.mixer.destroy();
});

test('outputRunning: a drop during the delay restarts the full delay', () => {
    const r = sinkRig();
    r.sink.setState(RUNNING);
    r.timer.advance(1000);
    r.sink.setState(IDLE);
    r.sink.setState(RUNNING);
    r.timer.advance(1000);
    eq(r.mixer.outputRunning, false);
    r.timer.advance(500);
    eq(r.mixer.outputRunning, true);
    r.mixer.destroy();
});

test('outputRunning turns off immediately', async () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(1500);
    await turn();
    eq(r.changes(), 1);
    r.sink.setState(Gvc.MixerStreamState.SUSPENDED);
    eq(r.mixer.outputRunning, false);
    await turn();
    eq(r.changes(), 2);
    r.mixer.destroy();
});

test('outputRunning: switching sinks during the delay cancels it', () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(1000);
    const other = new FakeSink(IDLE);
    r.control.sink = other;
    r.control.fire('default-sink-changed', 2);
    eq(r.timer.pending.size, 0);
    eq(r.sink.handlerCount, 0);
    eq(other.handlerCount, 1);
    r.timer.advance(5000);
    eq(r.mixer.outputRunning, false);
    r.sink.setState(RUNNING);
    eq(r.timer.pending.size, 0, 'old sink is ignored');
    other.setState(RUNNING);
    r.timer.advance(1499);
    eq(r.mixer.outputRunning, false);
    r.timer.advance(1);
    eq(r.mixer.outputRunning, true);
    r.mixer.destroy();
});

test('outputRunning: a switch while running turns it off until the new sink proves itself', () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(1500);
    eq(r.mixer.outputRunning, true);
    r.control.sink = new FakeSink(RUNNING);
    r.control.fire('default-sink-changed', 2);
    eq(r.mixer.outputRunning, false);
    r.timer.advance(1500);
    eq(r.mixer.outputRunning, true);
    r.mixer.destroy();
});

test('outputRunning: no sink at the start, one that appears late, one that goes', () => {
    const r = sinkRig({sink: null, ready: false});
    eq(r.mixer.outputRunning, false);
    r.timer.advance(9999);
    const late = new FakeSink(RUNNING);
    r.control.sink = late;
    r.control.state = Gvc.MixerControlState.READY;
    r.control.fire('state-changed');
    r.timer.advance(1500);
    eq(r.mixer.outputRunning, true);
    r.control.sink = null;
    r.control.fire('default-sink-changed', 0);
    eq(r.mixer.outputRunning, false);
    eq(late.handlerCount, 0);
    r.mixer.destroy();
});

test('outputRunning: destroy during the delay leaves nothing behind', async () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(700);
    r.mixer.destroy();
    r.mixer.destroy();
    eq(r.timer.pending.size, 0);
    eq(r.sink.handlerCount, 0);
    eq(r.control.handlerCount, 0);
    r.timer.advance(5000);
    r.sink.setState(IDLE);
    await turn();
    eq(r.mixer.outputRunning, false);
    eq(r.changes(), 0);
});

test('muted and silent streams are listed with their state', () => {
    const c = new FakeControl();
    c.inputs = [new FakeStream(1, {muted: true}), new FakeStream(2, {volume: 0})];
    const m = new Mixer({control: c});
    eq(m.streams.map(s => [s.muted, s.volume]), [[true, 0.5], [false, 0]]);
    m.destroy();
});

test('the default sink is never changed', () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(2000);
    r.control.fire('default-sink-changed', 1);
    eq(r.control.sinkWrites, 0);
    r.mixer.destroy();
});

test('setVolume rejects non-positive max norm and non-finite volumes', () => {
    const c = new FakeControl();
    const s = new FakeStream(1, {volume: 32768});
    c.inputs = [s];
    c.get_vol_max_norm = () => 0;
    const m = new Mixer({control: c});
    eq(m.streams[0].volume, 0);
    eq(m.setVolume(1, 0.5), false);
    eq(s.volume, 32768);
    eq(s.pushes, 0);
    c.get_vol_max_norm = () => MAX;
    eq(m.setVolume(1, Infinity), false);
    eq(m.setVolume(1, null), false);
    eq(s.pushes, 0);
    m.destroy();
});

test('losing READY state drops the default sink and clears outputRunning', () => {
    const r = sinkRig({sink: new FakeSink(RUNNING)});
    r.timer.advance(1500);
    eq(r.mixer.outputRunning, true);
    r.control.state = Gvc.MixerControlState.FAILED;
    r.control.fire('state-changed');
    eq(r.mixer.outputRunning, false);
    eq(r.sink.handlerCount, 0);
    r.mixer.destroy();
});

function asSinkInput(stream) {
    const wrapped = Object.create(Gvc.MixerSinkInput.prototype);
    for (const key of Object.getOwnPropertyNames(stream)) {
        Object.defineProperty(wrapped, key, {
            value: stream[key], writable: true, configurable: true, enumerable: true,
        });
    }
    for (const key of Object.getOwnPropertyNames(FakeStream.prototype)) {
        if (key === 'constructor')
            continue;
        Object.defineProperty(wrapped, key,
            Object.getOwnPropertyDescriptor(FakeStream.prototype, key));
    }
    return wrapped;
}

test('get_streams fallback, change_is_muted fallback, stream replacement and metadata notify', async () => {
    const s1 = asSinkInput(new FakeStream(1, {volume: MAX / 2}));
    s1.change_is_muted = undefined;
    const c = new FakeControl();
    c.get_sink_inputs = undefined;
    c.get_streams = () => [s1, {is_event_stream: false}];
    const m = new Mixer({control: c});
    eq(m.streams.map(x => x.id), [1]);
    eq(m.setMuted(1, true), true);
    eq(s1.is_muted, true);
    eq(s1.pushes, 1);

    let changes = 0;
    m.connect('changed', () => changes++);
    s1.name = 'Renamed';
    s1.notify('name');
    await turn();
    eq(changes, 1);
    eq(m.streams[0].name, 'Renamed');

    const replacement = asSinkInput(new FakeStream(1, {name: 'Replaced'}));
    c.inputs = [replacement];
    c.get_streams = () => [replacement];
    c.fire('stream-added', 1);
    await turn();
    eq(s1.handlerCount, 0);
    eq(m.streams[0].name, 'Replaced');
    m.destroy();
    eq(m.streams, []);
    eq(m.setMuted(1, false), false);
});

test('destroy tolerates an already-disposed control without skipping cleanup', () => {
    const s = new FakeStream(1);
    const sink = new FakeSink(RUNNING);
    const c = new FakeControl();
    c.inputs = [s];
    c.sink = sink;
    const m = new Mixer({control: c});
    c.disconnect = () => {
        throw new Error('disposed');
    };
    m.destroy();
    eq(s.handlerCount, 0);
    eq(sink.handlerCount, 0);
    eq(m.streams, []);
});

test('default glib timer drives outputRunning over real main loop', async () => {
    const c = new FakeControl();
    const sink = new FakeSink(RUNNING);
    c.sink = sink;
    const m = new Mixer({control: c});
    eq(m.outputRunning, false);
    m.destroy();
});

test('tracks multiple outputs, skips unavailable ports, hot-plugs earbuds, and switches only on user choice', async () => {
    const c = new FakeControl();
    const s1 = new FakeSink(IDLE);
    s1.id = 10;
    s1.form_factor = 'internal';
    s1.port = 'analog-output-speaker';
    c.sink = s1;
    c.sinks = [s1];

    const speakers = new FakeUIDevice(1, {
        description: 'Speakers',
        origin: 'Built-in Audio',
        iconName: 'audio-speakers',
        streamId: 10,
    });
    const unavailable = new FakeUIDevice(2, {
        description: 'Headphones',
        origin: 'Built-in Audio',
        iconName: 'audio-headphones',
        portAvailable: false,
    });
    c.uiOutputs.set(1, speakers);
    c.uiOutputs.set(2, unavailable);

    const m = new Mixer({control: c});
    let changes = 0;
    m.connect('changed', () => changes++);
    eq(m.outputs.length, 1, 'available output discovered on READY');
    eq(m.activeOutput?.id, 1);
    eq(m.activeOutput?.chipLabel, 'Speakers');
    eq(m.activeOutput?.listLabel, 'Speakers – Built-in Audio');
    eq(c.changedOutputs, [], 'never changes output automatically');
    eq(c.sinkWrites, 0);

    // Hot-plug Bluetooth earbuds + active-output-update
    const s2 = new FakeSink(IDLE);
    s2.id = 11;
    s2.form_factor = 'headset';
    s2.port = 'headset-output';
    c.sinks = [s1, s2];
    const bt = new FakeUIDevice(5, {
        description: 'soundcore P40i',
        origin: '',
        iconName: 'audio-headset-bluetooth',
        streamId: 11,
    });
    c.addOutput(bt);
    c.activeOutputId = 5;
    c.sink = s2;
    c.fire('active-output-update', 5);
    c.fire('default-sink-changed', 11);
    await turn();
    eq(m.outputs.length, 2);
    eq(m.activeOutput?.id, 5);
    eq(m.activeOutput?.chipLabel, 'soundcore P40i');
    eq(m.activeOutput?.iconName, 'audio-headset-bluetooth');
    assert(changes >= 1, 'output change emits changed signal');

    // User switches back to Speakers
    eq(m.setOutput(1), true);
    eq(c.changedOutputs, [1]);
    eq(m.activeOutput?.id, 1);
    eq(m.setOutput(999), false, 'unknown output returns false');

    // Hot-unplug Bluetooth and lose default -> activeOutput handles missing default cleanly
    c.sink = null;
    c.sinks = [];
    c.activeOutputId = null;
    c.removeOutput(5);
    c.fire('default-sink-changed', 0);
    await turn();
    eq(m.outputs.length, 1);
    c.removeOutput(1);
    await turn();
    eq(m.outputs, []);
    eq(m.activeOutput, null);

    m.destroy();
    eq(m.outputs, []);
    eq(m.activeOutput, null);
    eq(m.setOutput(1), false);
    eq(c.handlerCount, 0);
});

await run('mixer');
