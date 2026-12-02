// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PATH = '/org/mpris/MediaPlayer2';
const IFACE_ROOT = 'org.mpris.MediaPlayer2';
const IFACE_PLAYER = 'org.mpris.MediaPlayer2.Player';
const IFACE_PROPS = 'org.freedesktop.DBus.Properties';
const WRITABLE = new Set(['Shuffle', 'LoopStatus', 'Volume']);

export function metadata(entries) {
    return new GLib.Variant('a{sv}', entries);
}

export function defaultRoot() {
    return {
        CanQuit: new GLib.Variant('b', true),
        CanRaise: new GLib.Variant('b', true),
        HasTrackList: new GLib.Variant('b', false),
        Identity: new GLib.Variant('s', 'Fake'),
        DesktopEntry: new GLib.Variant('s', 'fake'),
    };
}

export function defaultPlayer() {
    return {
        PlaybackStatus: new GLib.Variant('s', 'Paused'),
        LoopStatus: new GLib.Variant('s', 'None'),
        Shuffle: new GLib.Variant('b', false),
        Volume: new GLib.Variant('d', 0.5),
        Position: new GLib.Variant('x', 1000),
        Metadata: metadata({
            'mpris:trackid': new GLib.Variant('o', '/fake/1'),
            'mpris:length': new GLib.Variant('x', 200000000),
            'xesam:title': new GLib.Variant('s', 'One'),
        }),
        CanGoNext: new GLib.Variant('b', true),
        CanGoPrevious: new GLib.Variant('b', true),
        CanPlay: new GLib.Variant('b', true),
        CanPause: new GLib.Variant('b', true),
        CanSeek: new GLib.Variant('b', true),
        CanControl: new GLib.Variant('b', true),
    };
}

function _xml(iface, props, extra) {
    const lines = Object.entries(props).map(([name, v]) =>
        `<property name="${name}" type="${v.get_type_string()}" access="${
            WRITABLE.has(name) ? 'readwrite' : 'read'}"/>`);
    return `<node><interface name="${iface}">${extra}${lines.join('')}</interface></node>`;
}

const ROOT_METHODS = '<method name="Raise"/><method name="Quit"/>';
const PLAYER_METHODS = `
<method name="Next"/><method name="Previous"/><method name="Pause"/>
<method name="PlayPause"/><method name="Stop"/><method name="Play"/>
<method name="Seek"><arg type="x" direction="in"/></method>
<method name="SetPosition"><arg type="o" direction="in"/><arg type="x" direction="in"/></method>
<signal name="Seeked"><arg type="x"/></signal>`;

// An MPRIS player on its own bus connection, for tests that run a real
// watcher against a private bus.
export class FakePlayer {
    constructor({connection, name, root = defaultRoot(), player = defaultPlayer()}) {
        this.connection = connection;
        this.name = name;
        this.root = root;
        this.player = player;
        this.calls = [];
        this._regs = [];
        this._ownerId = 0;
    }

    get uniqueName() {
        return this.connection.get_unique_name();
    }

    export() {
        const register = (iface, props, methods, extra) => {
            const info = Gio.DBusNodeInfo.new_for_xml(_xml(iface, props, extra)).interfaces[0];
            this._regs.push(this.connection.register_object(PATH, info,
                (c, sender, path, ifaceName, method, params, invocation) =>
                    this._onMethod(ifaceName, method, params, invocation),
                (c, sender, path, ifaceName, prop) => props[prop] ?? null,
                (c, sender, path, ifaceName, prop, value) =>
                    this._onSet(props, ifaceName, prop, value)));
        };
        register(IFACE_ROOT, this.root, null, ROOT_METHODS);
        register(IFACE_PLAYER, this.player, null, PLAYER_METHODS);
    }

    // Claims the bus name and resolves once it is ours.
    own() {
        return new Promise(resolve => {
            this._ownerId = Gio.bus_own_name_on_connection(this.connection,
                this.name, Gio.BusNameOwnerFlags.NONE, () => resolve(), null);
        });
    }

    release() {
        if (this._ownerId) {
            Gio.bus_unown_name(this._ownerId);
            this._ownerId = 0;
        }
    }

    _onMethod(iface, method, params, invocation) {
        const args = params.recursiveUnpack();
        this.calls.push({iface, method, args});
        if (method === 'SetPosition') {
            const [trackId, position] = args;
            const current = this.player.Metadata.lookup_value('mpris:trackid', null);
            if (current && current.get_string()[0] === trackId)
                this.player.Position = new GLib.Variant('x', position);
        }
        invocation.return_value(null);
    }

    _onSet(props, iface, prop, value) {
        this.calls.push({iface, method: 'Set', args: [prop, value.recursiveUnpack()]});
        props[prop] = value;
        this.emitChanged(iface, {[prop]: value});
        return true;
    }

    emitChanged(iface, changed = {}, invalidated = []) {
        this.connection.emit_signal(null, PATH, IFACE_PROPS, 'PropertiesChanged',
            new GLib.Variant('(sa{sv}as)', [iface, changed, invalidated]));
    }

    set(prop, variant, {iface = IFACE_PLAYER, signal = true} = {}) {
        const props = iface === IFACE_PLAYER ? this.player : this.root;
        props[prop] = variant;
        if (signal)
            this.emitChanged(iface, {[prop]: variant});
    }

    invalidate(prop, variant, iface = IFACE_PLAYER) {
        const props = iface === IFACE_PLAYER ? this.player : this.root;
        props[prop] = variant;
        this.emitChanged(iface, {}, [prop]);
    }

    seeked(us) {
        this.connection.emit_signal(null, PATH, IFACE_PLAYER, 'Seeked',
            new GLib.Variant('(x)', [us]));
    }

    unexport() {
        if (this._filterId) {
            this.connection.remove_filter(this._filterId);
            }
        for (const id of this._regs)
            this.connection.unregister_object(id);
        this._regs = [];
    }

    close() {
        this.release();
        this.unexport();
        try {
            this.connection.close_sync(null);
        } catch (e) {
            // Already closed.
        }
    }
}

// A separate process that owns a player name and can then be frozen, so it
// holds the name but never answers a call.
export class StalledPlayer {
    constructor(name) {
        const code = `
            const {Gio, GLib} = imports.gi;
            Gio.bus_own_name(Gio.BusType.SESSION, '${name}',
                Gio.BusNameOwnerFlags.NONE, null, null, null);
            GLib.MainLoop.new(null, false).run();`;
        this.proc = Gio.Subprocess.new(['gjs', '-c', code],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
    }

    freeze() {
        this.proc.send_signal(19);
    }

    kill() {
        this.proc.send_signal(9);
    }
}
