// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import Gvc from 'gi://Gvc';
import {Emitter} from './signals.js';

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
        this._signature = '';

        this._controlIds = [
            control.connect('state-changed', () => {
                this._sync();
                this._watchSink();
            }),
            control.connect('stream-added', () => this._sync()),
            control.connect('stream-removed', () => this._sync()),
            control.connect('default-sink-changed', () => {
                if (this._destroyed)
                    return;
                this._watchSink();
                this.emit('output-changed');
            }),
        ];
        this._sync(false);
        this._watchSink(false);
        this._signature = JSON.stringify([this.streams, this._outputRunning]);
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

    _queueChanged() {
        if (this._idleId || this._destroyed)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const signature = JSON.stringify([this.streams, this._outputRunning]);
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
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        this._control = null;
        this._timer = null;
        this.disconnectAll();
    }
}
