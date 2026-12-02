// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import Gvc from 'gi://Gvc';
import {Emitter} from './signals.js';
import {formatOutputLabel} from './mixerLogic.js';

const STREAM_PROPS = [
    'notify::volume', 'notify::is-muted',
    'notify::name', 'notify::icon-name', 'notify::application-id',
];

// Output must run this long before it counts, so a notification sound or the
// moment after a player pauses is not taken for playback.
export const RUNNING_DELAY_MS = 1500;

const _glibTimer = {
    add: (ms, callback) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        callback();
        return GLib.SOURCE_REMOVE;
    }),
    remove: id => GLib.source_remove(id),
};

function _clamp01(value) {
    return Math.min(Math.max(value, 0), 1);
}

export class Mixer extends Emitter {
    constructor({control, timer = _glibTimer}) {
        super();
        this._control = control;
        this._timer = timer;
        this._sink = null;
        this._sinkStateId = 0;
        this._timerId = 0;
        this._outputRunning = false;
        this._destroyed = false;
        this._idleId = 0;
        this._streams = new Map();
        this._uiOutputs = new Map();
        this._fallbackSinks = new Map();
        this._outputs = [];
        this._activeOutputId = null;
        this._signature = '';

        this._controlIds = [
            control.connect('state-changed', () => {
                this._sync();
                this._watchSink();
                this._syncOutputs();
            }),
            control.connect('stream-added', () => this._sync()),
            control.connect('stream-removed', () => this._sync()),
            control.connect('default-sink-changed', () => {
                if (this._destroyed)
                    return;
                this._watchSink();
                this._syncOutputs();
                this.emit('output-changed');
            }),
            control.connect('output-added', (_c, id) => this._onOutputAdded(id)),
            control.connect('output-removed', (_c, id) => this._onOutputRemoved(id)),
            control.connect('active-output-update', (_c, id) => this._onActiveOutputUpdate(id)),
            control.connect('card-added', () => this._syncOutputs()),
            control.connect('card-removed', () => this._syncOutputs()),
        ];
        this._sync(false);
        this._watchSink(false);
        this._syncOutputs(false);
        this._signature = JSON.stringify([this.streams, this._outputRunning, this._outputs]);
    }

    get _ready() {
        return this._control.get_state() === Gvc.MixerControlState.READY;
    }

    // The 46 API has get_sink_inputs(); filtering get_streams() keeps newer
    // versions that might drop it working.
    _playbackStreams() {
        const control = this._control;
        const list = typeof control.get_sink_inputs === 'function'
            ? control.get_sink_inputs()
            : control.get_streams().filter(s => s instanceof Gvc.MixerSinkInput);
        return (list ?? []).filter(s => s && !s.is_event_stream);
    }

    _sync(notify = true) {
        if (this._destroyed)
            return;
        const current = new Map();
        if (this._ready) {
            for (const stream of this._playbackStreams())
                current.set(stream.get_id(), stream);
        }

        for (const [id, entry] of this._streams) {
            if (current.get(id) !== entry.stream) {
                this._release(entry);
                this._streams.delete(id);
            }
        }
        for (const [id, stream] of current) {
            if (this._streams.has(id))
                continue;
            const ids = STREAM_PROPS.map(prop =>
                stream.connect(prop, () => this._queueChanged()));
            this._streams.set(id, {stream, ids});
        }
        if (notify)
            this._queueChanged();
    }

    _release(entry) {
        for (const id of entry.ids) {
            try {
                entry.stream.disconnect(id);
            } catch (e) {
                // The stream object is already gone.
            }
        }
        entry.ids = [];
    }

    _describe(stream) {
        const max = this._control.get_vol_max_norm();
        const volume = max > 0 ? _clamp01(stream.volume / max) : 0;
        return {
            id: stream.get_id(),
            name: stream.name ?? '',
            appId: stream.get_application_id?.() ?? stream.application_id ?? '',
            iconName: stream.icon_name ?? '',
            volume: Number.isFinite(volume) ? volume : 0,
            muted: !!stream.is_muted,
        };
    }

    get outputRunning() {
        return this._outputRunning;
    }

    // Gvc reports no state for application streams, but the default sink's
    // state does follow whether anything is playing.
    _watchSink(notify = true) {
        if (this._destroyed)
            return;
        const sink = this._ready ? (this._control.get_default_sink?.() ?? null) : null;
        if (sink !== this._sink) {
            this._releaseSink();
            this._sink = sink;
            if (sink)
                this._sinkStateId = sink.connect('notify::state', () => this._onSinkState());
            this._setRunning(false, notify);
        }
        this._onSinkState(notify);
    }

    _releaseSink() {
        this._cancelTimer();
        if (this._sink && this._sinkStateId) {
            try {
                this._sink.disconnect(this._sinkStateId);
            } catch (e) {
                // The sink object is already gone.
            }
        }
        this._sink = null;
        this._sinkStateId = 0;
    }

    _cancelTimer() {
        if (!this._timerId)
            return;
        this._timer.remove(this._timerId);
        this._timerId = 0;
    }

    _onSinkState(notify = true) {
        if (this._destroyed)
            return;
        if (this._sink?.state === Gvc.MixerStreamState.RUNNING) {
            if (!this._outputRunning && !this._timerId) {
                this._timerId = this._timer.add(RUNNING_DELAY_MS, () => {
                    this._timerId = 0;
                    if (!this._destroyed && this._sink?.state === Gvc.MixerStreamState.RUNNING)
                        this._setRunning(true);
                });
            }
        } else {
            this._cancelTimer();
            this._setRunning(false, notify);
        }
    }

    /**
     * Makes a running output prove itself again. Players report a pause a little
     * before the output goes idle, and that sound belongs to nobody else.
     */
    restartOutputDelay() {
        if (this._destroyed)
            return;
        this._cancelTimer();
        this._setRunning(false);
        this._onSinkState();
    }

    _setRunning(value, notify = true) {
        if (this._outputRunning === value)
            return;
        this._outputRunning = value;
        if (notify)
            this._queueChanged();
    }

    get streams() {
        return [...this._streams.values()].map(e => this._describe(e.stream));
    }

    get outputs() {
        return this._outputs.map(o => ({...o}));
    }

    get activeOutput() {
        const active = this._outputs.find(o => o.active);
        return active ? {...active} : null;
    }

    _deviceId(device, fallback = 0) {
        const id = device?.get_id?.() ?? device?.id ?? fallback;
        return typeof id === 'number' ? id : fallback;
    }

    _onOutputAdded(id) {
        if (this._destroyed || !this._ready)
            return;
        const dev = this._control.lookup_output_id?.(id);
        if (dev)
            this._uiOutputs.set(id, dev);
        this._syncOutputs();
    }

    _onOutputRemoved(id) {
        if (this._destroyed)
            return;
        this._uiOutputs.delete(id);
        if (this._activeOutputId === id)
            this._activeOutputId = null;
        this._syncOutputs();
    }

    _onActiveOutputUpdate(id) {
        if (this._destroyed)
            return;
        this._activeOutputId = id;
        if (this._ready && !this._uiOutputs.has(id)) {
            const dev = this._control.lookup_output_id?.(id);
            if (dev)
                this._uiOutputs.set(id, dev);
        }
        this._syncOutputs();
    }

    _syncOutputs(notify = true) {
        if (this._destroyed)
            return;
        this._fallbackSinks.clear();
        if (!this._ready) {
            this._uiOutputs.clear();
            this._activeOutputId = null;
            this._outputs = [];
            if (notify)
                this._queueChanged();
            return;
        }

        const lookup = typeof this._control.lookup_output_id === 'function'
            ? id => this._control.lookup_output_id(id) : null;
        if (lookup) {
            for (const id of [...this._uiOutputs.keys()]) {
                const dev = lookup(id);
                if (!dev || dev.port_available === false)
                    this._uiOutputs.delete(id);
                else
                    this._uiOutputs.set(id, dev);
            }
        }

        const sinks = typeof this._control.get_sinks === 'function'
            ? (this._control.get_sinks() ?? []) : (this._sink ? [this._sink] : []);
        let maxKnownId = 0;
        for (const sink of sinks) {
            const dev = this._control.lookup_device_from_stream?.(sink);
            if (dev && dev.port_available !== false) {
                const id = this._deviceId(dev);
                if (id > 0) {
                    this._uiOutputs.set(id, dev);
                    maxKnownId = Math.max(maxKnownId, id);
                }
            }
        }
        if (lookup) {
            for (const id of this._uiOutputs.keys()) {
                if (typeof id === 'number')
                    maxKnownId = Math.max(maxKnownId, id);
            }
            const limit = Math.max(32, maxKnownId + 16);
            for (let id = 1; id <= limit; id++) {
                const dev = lookup(id);
                if (dev && dev.port_available !== false)
                    this._uiOutputs.set(id, dev);
                else if (!dev)
                    this._uiOutputs.delete(id);
            }
        }

        const defaultSink = this._control.get_default_sink?.() ?? this._sink ?? null;
        const defaultSinkId = defaultSink?.get_id?.() ?? defaultSink?.id ?? null;
        let activeKey = null;
        if (this._activeOutputId !== null && this._uiOutputs.has(this._activeOutputId)) {
            activeKey = this._activeOutputId;
        } else if (defaultSink) {
            const dev = this._control.lookup_device_from_stream?.(defaultSink);
            const devId = dev ? this._deviceId(dev) : null;
            if (devId !== null && this._uiOutputs.has(devId)) {
                activeKey = devId;
            } else if (defaultSinkId != null) {
                for (const [id, d] of this._uiOutputs) {
                    if ((d.get_stream_id?.() ?? d.stream_id) === defaultSinkId) {
                        activeKey = id;
                        break;
                    }
                }
            }
        }

        const list = [];
        for (const [id, dev] of [...this._uiOutputs.entries()].sort((a, b) => a[0] - b[0])) {
            if (dev.port_available === false)
                continue;
            const description = dev.get_description?.() ?? dev.description ?? '';
            const origin = dev.get_origin?.() ?? dev.origin ?? '';
            const {chipLabel, listLabel} = formatOutputLabel({description, origin});
            const streamId = dev.get_stream_id?.() ?? dev.stream_id;
            const stream = this._control.get_stream_from_device?.(dev) ??
                sinks.find(s => (s.get_id?.() ?? s.id) === streamId) ?? null;
            const iconName = dev.get_icon_name?.() ?? dev.icon_name ??
                stream?.get_icon_name?.() ?? stream?.icon_name ?? '';
            const formFactor = stream?.get_form_factor?.() ?? stream?.form_factor ?? '';
            const portName = dev.get_port?.() ?? dev.port_name ?? stream?.get_port?.() ?? stream?.port ?? '';
            list.push({
                id,
                chipLabel,
                listLabel,
                iconName,
                formFactor,
                portName,
                active: id === activeKey,
            });
        }

        if (list.length === 0) {
            for (const sink of sinks) {
                const sid = sink?.get_id?.() ?? sink?.id;
                const desc = sink?.get_description?.() ?? sink?.description ?? sink?.get_name?.() ?? sink?.name ?? '';
                if (sid == null || !desc)
                    continue;
                const fid = `sink:${sid}`;
                this._fallbackSinks.set(fid, sink);
                const {chipLabel, listLabel} = formatOutputLabel({description: desc});
                list.push({
                    id: fid,
                    chipLabel,
                    listLabel,
                    iconName: sink.get_icon_name?.() ?? sink.icon_name ?? '',
                    formFactor: sink.get_form_factor?.() ?? sink.form_factor ?? '',
                    portName: sink.get_port?.() ?? sink.port ?? '',
                    active: defaultSinkId != null && sid === defaultSinkId,
                });
            }
        }

        this._outputs = list;
        if (notify)
            this._queueChanged();
    }

    /** Switches default audio output only when explicitly chosen by the user. */
    setOutput(id) {
        if (this._destroyed || !this._ready || id == null)
            return false;
        const dev = (typeof id === 'number' ? this._control.lookup_output_id?.(id) : null) ??
            this._uiOutputs.get(id) ?? null;
        if (dev && typeof this._control.change_output === 'function') {
            this._control.change_output(dev);
            return true;
        }
        const sink = this._fallbackSinks.get(id) ?? null;
        if (sink && typeof this._control.set_default_sink === 'function') {
            this._control.set_default_sink(sink);
            return true;
        }
        return false;
    }

    _queueChanged() {
        if (this._idleId || this._destroyed)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const signature = JSON.stringify([this.streams, this._outputRunning, this._outputs]);
            if (signature !== this._signature) {
                this._signature = signature;
                this.emit('changed');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    setVolume(id, value) {
        const entry = this._streams.get(id);
        if (!entry || this._destroyed || typeof value !== 'number' ||
            !Number.isFinite(value))
            return false;
        const max = this._control.get_vol_max_norm();
        if (!Number.isFinite(max) || max <= 0)
            return false;
        entry.stream.volume = Math.round(_clamp01(value) * max);
        entry.stream.push_volume();
        return true;
    }

    setMuted(id, muted) {
        const entry = this._streams.get(id);
        if (!entry || this._destroyed || typeof muted !== 'boolean')
            return false;
        if (typeof entry.stream.change_is_muted === 'function') {
            entry.stream.change_is_muted(muted);
        } else {
            entry.stream.is_muted = muted;
            entry.stream.push_volume();
        }
        return true;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        for (const id of this._controlIds) {
            try {
                this._control.disconnect(id);
            } catch (e) {
                // The control object is already gone.
            }
        }
        this._controlIds = [];
        this._releaseSink();
        for (const entry of this._streams.values())
            this._release(entry);
        this._streams.clear();
        this._uiOutputs.clear();
        this._fallbackSinks.clear();
        this._outputs = [];
        this._activeOutputId = null;
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        this._control = null;
        this._timer = null;
        this.disconnectAll();
    }
}
