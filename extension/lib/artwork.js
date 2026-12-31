// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    isAllowedContentType, isAllowedWebUri, isPublicIp, isRedirectStatus,
} from './artworkLogic.js';
import {extractPalette} from './palette.js';

let _Soup = null;
async function _getSoup() {
    if (!_Soup)
        _Soup = (await import('gi://Soup?version=3.0')).default;
    return _Soup;
}

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_PIXELS = 40 * 1000 * 1000;
const MAX_SIZE = 1024;
const FALLBACK_PIXELS = 2 * 1000 * 1000;
const THUMBNAILER = 'gdk-pixbuf-thumbnailer';
const MAX_URL = 8192;
const MAX_REDIRECTS = 3;
const CACHE_LIMIT = 2;
const CHUNK = 64 * 1024;
const USER_AGENT = 'Hippocrene';

function _defaultAllowedAddress(addr) {
    return addr instanceof Gio.InetAddress && isPublicIp(addr.to_string());
}

function _u16le(b, o) {
    return b[o] | (b[o + 1] << 8);
}

function _u16be(b, o) {
    return (b[o] << 8) | b[o + 1];
}

function _u32be(b, o) {
    return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function _u32le(b, o) {
    return ((b[o + 3] << 24) | (b[o + 2] << 16) | (b[o + 1] << 8) | b[o]) >>> 0;
}

function _tag(b, o, s) {
    for (let i = 0; i < s.length; i++) {
        if (b[o + i] !== s.charCodeAt(i))
            return false;
    }
    return true;
}

// Reads the claimed size and format from the header ourselves. GdkPixbuf.PixbufLoader
// allocates the full image on the calling thread as soon as it sees the header,
// even when told to stop, so it cannot be used for this check. Only formats we
// validate strictly here are accepted.
function _imageInfo(b) {
    const n = b.length;
    if (n >= 24 && b[0] === 0x89 && _tag(b, 1, 'PNG\r\n\x1a\n') &&
        _u32be(b, 8) === 13 && _tag(b, 12, 'IHDR'))
        return {width: _u32be(b, 16), height: _u32be(b, 20), format: 'png'};
    if (n >= 10 && (_tag(b, 0, 'GIF87a') || _tag(b, 0, 'GIF89a')))
        return {width: _u16le(b, 6), height: _u16le(b, 8), format: 'gif'};
    if (n >= 26 && _tag(b, 0, 'BM')) {
        if (_u32le(b, 14) === 12)
            return {width: _u16le(b, 18), height: _u16le(b, 20), format: 'bmp'};
        const h = _u32le(b, 22) | 0;
        return {width: _u32le(b, 18) | 0, height: Math.abs(h), format: 'bmp'};
    }
    if (n >= 30 && _tag(b, 0, 'RIFF') && _tag(b, 8, 'WEBP')) {
        if (_tag(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a)
            return {width: _u16le(b, 26) & 0x3fff, height: _u16le(b, 28) & 0x3fff, format: 'webp'};
        if (_tag(b, 12, 'VP8L') && b[20] === 0x2f) {
            const bits = _u32le(b, 21);
            return {width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, format: 'webp'};
        }
        if (_tag(b, 12, 'VP8X')) {
            return {
                width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
                height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)),
                format: 'webp',
            };
        }
        return null;
    }
    if (n >= 4 && b[0] === 0xff && b[1] === 0xd8) {
        let o = 2;
        while (o + 4 <= n) {
            if (b[o] !== 0xff) {
                o++;
                continue;
            }
            const m = b[o + 1];
            if (m === 0xff) {
                o++;
                continue;
            }
            if (m === 0x01 || (m >= 0xd0 && m <= 0xd9) || m === 0) {
                o += 2;
                continue;
            }
            if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
                if (o + 9 > n)
                    return null;
                return {width: _u16be(b, o + 7), height: _u16be(b, o + 5), format: 'jpeg'};
            }
            const segLen = _u16be(b, o + 2);
            if (segLen < 2)
                return null;
            o += 2 + segLen;
        }
    }
    return null;
}

// The decoder shows a truncated file as a half-grey image; treat it as broken.
function _truncated(b, format) {
    const n = b.length;
    const tail = o => b.subarray(Math.max(0, n - o));
    if (format === 'png') {
        const t = tail(64);
        for (let i = 0; i + 4 <= t.length; i++) {
            if (_tag(t, i, 'IEND'))
                return false;
        }
        return true;
    }
    if (format === 'jpeg')
        return !tail(512).some((v, i, a) => v === 0xff && a[i + 1] === 0xd9);
    if (format === 'gif')
        return !tail(16).includes(0x3b);
    if (format === 'webp')
        return _u32le(b, 4) + 8 > n;
    return false;
}

function _call(obj, start, finish, ...args) {
    return new Promise((resolve, reject) => {
        obj[start](...args, (source, res) => {
            try {
                resolve(obj[finish](res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function _closeQuietly(stream) {
    try {
        stream.close_async(GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                s.close_finish(res);
            } catch (e) {
                // Nothing to do: the stream is being thrown away.
            }
        });
    } catch (e) {
        // Same.
    }
}

export class Artwork {
    /**
     * @param {object} [options]
     * @param {number} [options.inlinePixels] images this small decode in the Shell
     *   instead of in the thumbnailer: a 64 px cover costs far less than a process
     * @param {boolean} [options.palette] whether results carry a colour palette
     * @param {number} [options.cacheLimit] how many results to keep
     */
    constructor({session = null, timeoutMs = TIMEOUT_MS,
        isAllowedAddress = null, resolver = null, thumbnailer = THUMBNAILER,
        inlinePixels = 0, palette = true, cacheLimit = CACHE_LIMIT} = {}) {
        this._session = session;
        this._ownSession = false;
        this._timeoutMs = timeoutMs;
        this._isAllowedAddress = isAllowedAddress ?? _defaultAllowedAddress;
        this._resolver = resolver;
        this._thumbnailer = thumbnailer;
        this._inlinePixels = Math.min(Math.max(0, inlinePixels), FALLBACK_PIXELS);
        this._palette = palette;
        this._cacheLimit = Math.max(0, cacheLimit);
        this._cache = new Map();
        this._job = null;
        this._destroyed = false;
    }

    load(url, size) {
        if (this._destroyed)
            return Promise.resolve(null);
        this._endJob();
        const job = {cancellable: new Gio.Cancellable(), source: 0};
        this._job = job;
        return this._run(job, url, size).catch(() => null).then(result => {
            const current = job === this._job && !this._destroyed &&
                !job.cancellable.is_cancelled();
            this._endJob(job);
            return current ? result : null;
        });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._endJob();
        this._cache.clear();
        if (this._ownSession && this._session) {
            try {
                this._session.abort();
            } catch (e) {
                // Already gone.
            }
        }
        this._session = null;
        this._resolver = null;
    }

    _endJob(only = null) {
        const job = this._job;
        if (!job || (only && only !== job))
            return;
        this._job = null;
        if (job.source) {
            GLib.source_remove(job.source);
            job.source = 0;
        }
        job.cancellable.cancel();
    }

    _alive(job) {
        return job === this._job && !this._destroyed && !job.cancellable.is_cancelled();
    }

    async _run(job, url, size) {
        if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL)
            return null;
        if (!Number.isInteger(size) || size < 1)
            return null;
        size = Math.min(size, MAX_SIZE);

        const key = `${url}\n${size}`;
        const hit = this._cache.get(key);
        if (hit) {
            this._cache.delete(key);
            this._cache.set(key, hit);
            await Promise.resolve();
            return this._alive(job) ? hit : null;
        }

        let uri;
        try {
            uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
        } catch (e) {
            return null;
        }
        const scheme = uri.get_scheme();
        if (scheme !== 'file' && scheme !== 'http' && scheme !== 'https')
            return null;

        job.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeoutMs, () => {
            job.source = 0;
            job.cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });

        const data = scheme === 'file'
            ? await this._readFile(job, uri, url)
            : await this._readWeb(job, uri);
        if (!data || !this._alive(job))
            return null;

        const info = _imageInfo(data);
        if (!info || _truncated(data, info.format))
            return null;
        const {width: w, height: h, format} = info;
        if (!(w > 0 && h > 0) || w * h > MAX_PIXELS)
            return null;

        const pixbuf = await this._decode(job, data, w, h, size, format);
        if (!pixbuf || !this._alive(job))
            return null;

        const palette = this._palette ? extractPalette({
            pixels: pixbuf.get_pixels(),
            width: pixbuf.get_width(),
            height: pixbuf.get_height(),
            rowstride: pixbuf.get_rowstride(),
            channels: pixbuf.get_n_channels(),
        }) : null;
        const result = {pixbuf, palette};
        this._cache.set(key, result);
        while (this._cache.size > this._cacheLimit)
            this._cache.delete(this._cache.keys().next().value);
        return result;
    }

    // GdkPixbuf's *_async loaders feed the decoder from main-loop callbacks, so a
    // large PNG still stalls the Shell. The full-size decode therefore runs in
    // gdk-pixbuf-thumbnailer (same decoder and scaling, never scaling up), and
    // only its small output is read back synchronously as an already-bounded PNG.
    async _decode(job, data, w, h, size, format) {
        const inline = w * h <= this._inlinePixels;
        const exe = !inline && this._thumbnailer
            ? GLib.find_program_in_path(this._thumbnailer) : null;
        let small = data;
        if (exe) {
            small = await this._thumbnail(job, exe, data, Math.min(size, Math.max(w, h)));
        } else if (w * h > FALLBACK_PIXELS) {
            return null;
        }
        if (!small || !this._alive(job))
            return null;
        if (exe) {
            const stream = Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(small));
            try {
                return GdkPixbuf.Pixbuf.new_from_stream_at_scale(
                    stream, -1, -1, true, job.cancellable);
            } finally {
                try {
                    stream.close(null);
                } catch (_e) {
                    // Nothing to do: the stream is being thrown away.
                }
            }
        }
        const loader = GdkPixbuf.PixbufLoader.new_with_type(format);
        let closed = false;
        const sizeSig = loader.connect('size-prepared', (l, lw, lh) => {
            if (lw > size || lh > size) {
                const f = size / Math.max(lw, lh);
                l.set_size(Math.max(1, Math.round(lw * f)), Math.max(1, Math.round(lh * f)));
            }
        });
        try {
            loader.write_bytes(new GLib.Bytes(small));
            closed = true;
            loader.close();
            return loader.get_pixbuf();
        } finally {
            loader.disconnect(sizeSig);
            if (!closed) {
                try {
                    loader.close();
                } catch (_e) {
                    // Incomplete stream after error.
                }
            }
        }
    }

    async _thumbnail(job, exe, data, side) {
        const proc = Gio.Subprocess.new([exe, '-s', String(side), '/dev/stdin', '/dev/stdout'],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
            Gio.SubprocessFlags.STDERR_SILENCE);
        const kill = () => proc.force_exit();
        const id = job.cancellable.connect(kill);
        if (job.cancellable.is_cancelled())
            kill();
        try {
            const [, out] = await _call(proc, 'communicate_async', 'communicate_finish',
                new GLib.Bytes(data), job.cancellable);
            if (!proc.get_successful() || !out || out.get_size() === 0)
                return null;
            return out.toArray();
        } finally {
            job.cancellable.disconnect(id);
            proc.force_exit();
        }
    }

    async _readFile(job, uri, url) {
        const host = uri.get_host();
        if (host && host !== 'localhost')
            return null;
        const file = Gio.File.new_for_uri(url);
        const info = await _call(file, 'query_info_async', 'query_info_finish',
            'standard::type,standard::size', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, job.cancellable);
        if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > MAX_BYTES)
            return null;
        const stream = await _call(file, 'read_async', 'read_finish',
            GLib.PRIORITY_DEFAULT, job.cancellable);
        try {
            return await this._drain(job, stream);
        } finally {
            _closeQuietly(stream);
        }
    }

    async _hostAllowed(job, host) {
        const literal = Gio.InetAddress.new_from_string(host);
        if (literal)
            return !!this._isAllowedAddress(literal);
        const resolver = this._resolver ?? Gio.Resolver.get_default();
        const addrs = await _call(resolver, 'lookup_by_name_async',
            'lookup_by_name_finish', host, job.cancellable);
        if (!Array.isArray(addrs) || addrs.length === 0)
            return false;
        return addrs.every(addr => this._isAllowedAddress(addr));
    }

    async _readWeb(job, initialUri) {
        const Soup = await _getSoup();
        if (!this._alive(job))
            return null;
        if (!this._session) {
            this._session = new Soup.Session({user_agent: USER_AGENT});
            this._ownSession = true;
        }
        let uri = initialUri;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!isAllowedWebUri(uri))
                return null;
            if (!await this._hostAllowed(job, uri.get_host()))
                return null;
            if (!this._alive(job))
                return null;

            const msg = Soup.Message.new_from_uri('GET', uri);
            if (!msg)
                return null;
            // Handle redirects manually and force fresh connections so every hop
            // verifies URI policy, DNS, and pre-request socket peer address.
            msg.set_flags(Soup.MessageFlags.NO_REDIRECT | Soup.MessageFlags.NEW_CONNECTION);
            // Soup sends no cookies without a jar and no referrer unless set.
            msg.get_request_headers().replace('User-Agent', USER_AGENT);
            let peerBlocked = false;
            const checkPeer = (addr, requireAddr) => {
                if (addr) {
                    if (!this._isAllowedAddress(addr)) {
                        peerBlocked = true;
                        job.cancellable.cancel();
                    }
                } else if (requireAddr && this._ownSession) {
                    peerBlocked = true;
                    job.cancellable.cancel();
                }
            };
            const netEventId = msg.connect('network-event', (_msg, event, conn) => {
                if (event !== Gio.SocketClientEvent.CONNECTING &&
                    event !== Gio.SocketClientEvent.CONNECTED)
                    return;
                let addr = null;
                try {
                    const sock = typeof conn?.get_remote_address === 'function'
                        ? conn : conn?.base_io_stream;
                    addr = sock?.get_remote_address?.()?.get_address?.() ?? null;
                } catch (_e) {
                    addr = null;
                }
                checkPeer(addr, event === Gio.SocketClientEvent.CONNECTED);
            });
            const gotHeadersId = msg.connect('got-headers', () => {
                const remote = msg.get_remote_address?.();
                const addr = remote?.get_address?.() ?? null;
                checkPeer(addr, true);
            });

            let stream = null;
            try {
                stream = await _call(this._session, 'send_async', 'send_finish',
                    msg, GLib.PRIORITY_DEFAULT, job.cancellable);
            } finally {
                msg.disconnect(netEventId);
                msg.disconnect(gotHeadersId);
            }

            try {
                if (peerBlocked || !this._alive(job))
                    return null;
                const status = msg.get_status();
                if (isRedirectStatus(status)) {
                    if (hop === MAX_REDIRECTS)
                        return null;
                    const location = msg.get_response_headers().get_one('Location');
                    if (!location)
                        return null;
                    let next;
                    try {
                        next = uri.parse_relative(location, GLib.UriFlags.NONE);
                    } catch (e) {
                        return null;
                    }
                    if (!isAllowedWebUri(next))
                        return null;
                    if (uri.get_scheme() === 'https' && next.get_scheme() === 'http')
                        return null;
                    uri = next;
                    continue;
                }
                if (status !== Soup.Status.OK)
                    return null;
                const ctype = msg.get_response_headers().get_one('Content-Type');
                if (!isAllowedContentType(ctype))
                    return null;
                return await this._drain(job, stream);
            } finally {
                if (stream)
                    _closeQuietly(stream);
            }
        }
        return null;
    }

    // The length header is never consulted: only bytes actually read count.
    async _drain(job, stream) {
        const parts = [];
        let total = 0;
        for (;;) {
            const bytes = await _call(stream, 'read_bytes_async', 'read_bytes_finish',
                CHUNK, GLib.PRIORITY_DEFAULT, job.cancellable);
            const n = bytes.get_size();
            if (n === 0)
                break;
            total += n;
            if (total > MAX_BYTES)
                return null;
            parts.push(bytes.toArray());
        }
        const out = new Uint8Array(total);
        let o = 0;
        for (const p of parts) {
            out.set(p, o);
            o += p.length;
        }
        return out;
    }
}
