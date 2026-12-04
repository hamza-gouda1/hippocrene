// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';
import System from 'system';

import {Artwork} from '../extension/lib/artwork.js';

let failures = 0;
let checks = 0;

function check(cond, msg) {
    checks++;
    if (!cond) {
        failures++;
        print(`FAIL: ${msg}`);
    }
}

const now = () => GLib.get_monotonic_time() / 1000;
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
const rssKb = () => parseInt(
    new TextDecoder().decode(GLib.file_get_contents('/proc/self/status')[1]).match(/VmRSS:\s+(\d+)/)[1], 10);

function makePixbuf(w, h) {
    const px = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 3;
            px[o] = 200 - (x * 100 / w);
            px[o + 1] = 40 + (y * 60 / h);
            px[o + 2] = 60;
        }
    }
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(px), GdkPixbuf.Colorspace.RGB,
        false, 8, w, h, w * 3);
}

function encode(pixbuf, type) {
    return Uint8Array.from(pixbuf.save_to_bufferv(type, [], [])[1]);
}

function crc32(b) {
    let r = 0xffffffff;
    for (const x of b) {
        r ^= x;
        for (let k = 0; k < 8; k++)
            r = r & 1 ? 0xedb88320 ^ (r >>> 1) : r >>> 1;
    }
    return (r ^ 0xffffffff) >>> 0;
}

function hostilePng(w, h) {
    const a = encode(makePixbuf(1, 1), 'png');
    const dv = new DataView(a.buffer);
    dv.setUint32(16, w);
    dv.setUint32(20, h);
    dv.setUint32(29, crc32(a.subarray(12, 29)));
    return a;
}

const dir = GLib.Dir.make_tmp('hippocrene-art-XXXXXX');
const fileUrl = name => `file://${dir}/${name}`;
const write = (name, data) => GLib.file_set_contents(`${dir}/${name}`, data);

function removeTree(path) {
    const d = Gio.File.new_for_path(path);
    const en = d.enumerate_children('standard::name,standard::type', 0, null);
    let info;
    while ((info = en.next_file(null))) {
        const c = d.get_child(info.get_name());
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            removeTree(c.get_path());
        else
            c.delete(null);
    }
    en.close(null);
    d.delete(null);
}

// Local server
const hits = {};
const seenHeaders = [];
const held = [];
const png = encode(makePixbuf(300, 200), 'png');
const server = new Soup.Server();
server.add_handler(null, (srv, msg, path) => {
    hits[path] = (hits[path] ?? 0) + 1;
    const h = msg.get_request_headers();
    seenHeaders.push({ua: h.get_one('User-Agent'), cookie: h.get_one('Cookie'),
        referer: h.get_one('Referer')});
    if (path === '/ok.png') {
        msg.set_status(200, null);
        msg.set_response('image/png', Soup.MemoryUse.COPY, png);
    } else if (path === '/big.bin') {
        msg.set_status(200, null);
        msg.set_response('image/png', Soup.MemoryUse.COPY, new Uint8Array(9 * 1024 * 1024));
    } else if (path === '/chunked.bin') {
        msg.set_status(200, null);
        msg.get_response_headers().set_encoding(Soup.Encoding.CHUNKED);
        msg.get_response_headers().set_content_type('image/png', null);
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 10; i++)
            msg.get_response_body().append(chunk);
    } else if (path === '/redirect') {
        msg.set_status(302, null);
        msg.get_response_headers().append('Location', 'file:///etc/hostname');
    } else if (path === '/redirect-loopback') {
        msg.set_status(302, null);
        msg.get_response_headers().append('Location',
            `http://[::1]:${server.get_uris()[0].get_port()}/ok.png`);
    } else if (path === '/redirect-loop') {
        msg.set_status(302, null);
        msg.get_response_headers().append('Location', '/redirect-loop');
    } else if (path === '/html.png') {
        msg.set_status(200, null);
        msg.set_response('text/html', Soup.MemoryUse.COPY,
            new TextEncoder().encode('<html>not an image</html>'));
    } else if (path === '/slow') {
        srv.pause_message(msg);
        held.push(msg);
    } else {
        msg.set_status(404, null);
    }
});
server.listen_local(0, 0);
const base = `http://127.0.0.1:${server.get_uris()[0].get_port()}`;

const ALLOW_LOCAL_IN_TEST = () => true;

async function main() {
    write('a.png', png);
    write('b.jpg', encode(makePixbuf(400, 200), 'jpeg'));
    write('c.png', encode(makePixbuf(50, 30), 'png'));
    write('d.png', encode(makePixbuf(80, 80), 'png'));
    write('e.png', encode(makePixbuf(90, 60), 'png'));
    write('f.png', encode(makePixbuf(70, 70), 'png'));
    let art = new Artwork({isAllowedAddress: ALLOW_LOCAL_IN_TEST});

    // Formats, aspect ratio, no upscaling
    let r = await art.load(fileUrl('a.png'), 100);
    check(r && r.pixbuf.get_width() === 100 && r.pixbuf.get_height() === 67, 'png scaled, aspect kept');
    check(r && r.palette.length === 3 && r.palette.every(c => c.every(v => v >= 0 && v <= 1)),
        'palette returned');
    r = await art.load(fileUrl('b.jpg'), 100);
    check(r && r.pixbuf.get_width() === 100 && r.pixbuf.get_height() === 50, 'jpeg scaled');
    r = await art.load(fileUrl('c.png'), 200);
    check(r && r.pixbuf.get_width() === 50 && r.pixbuf.get_height() === 30, 'no upscaling');
    r = await art.load(fileUrl('c.png'), 50);
    check(r && r.pixbuf.get_width() === 50, 'exact size untouched');
    r = await art.load('file://localhost' + `${dir}/c.png`, 50);
    check(r !== null, 'file://localhost accepted');

    // Failures
    check(await art.load(fileUrl('missing.png'), 100) === null, 'missing file');
    check(await art.load(fileUrl(''), 100) === null, 'folder');
    GLib.mkdir_with_parents(`${dir}/sub`, 0o755);
    check(await art.load(fileUrl('sub'), 100) === null, 'subfolder');
    Gio.Subprocess.new(['mkfifo', `${dir}/fifo`], Gio.SubprocessFlags.NONE).wait(null);
    let t = now();
    check(await art.load(fileUrl('fifo'), 100) === null, 'fifo');
    check(now() - t < 1000, 'fifo returns quickly');
    const corrupt = png.slice();
    for (let i = 40; i < corrupt.length - 20; i++)
        corrupt[i] = (i * 31) & 255;
    write('corrupt.png', corrupt);
    check(await art.load(fileUrl('corrupt.png'), 100) === null, 'corrupt image');
    write('trunc.png', png.slice(0, Math.floor(png.length / 2)));
    check(await art.load(fileUrl('trunc.png'), 100) === null, 'truncated image');
    write('text.png', new TextEncoder().encode('hello, not an image'));
    check(await art.load(fileUrl('text.png'), 100) === null, 'not an image');
    write('empty.png', new Uint8Array(0));
    check(await art.load(fileUrl('empty.png'), 100) === null, 'empty file');
    write('huge.png', hostilePng(30000, 30000));
    const before = rssKb();
    t = now();
    check(await art.load(fileUrl('huge.png'), 100) === null, 'huge dimensions in tiny file');
    check(rssKb() - before < 100 * 1024, `no big allocation (${rssKb() - before} kB)`);
    check(now() - t < 1000, 'huge header rejected quickly');
    write('over.png', hostilePng(7000, 6000));
    check(await art.load(fileUrl('over.png'), 100) === null, 'over 40 megapixels');
    write('big.bin', new Uint8Array(9 * 1024 * 1024));
    check(await art.load(fileUrl('big.bin'), 100) === null, 'oversized file');

    // Web
    r = await art.load(`${base}/ok.png`, 100);
    check(r && r.pixbuf.get_width() === 100, 'http load');
    const h = seenHeaders[0] ?? {};
    check(h.ua === 'Hippocrene' && !h.cookie && !h.referer, 'no cookie, referrer or details sent');
    check(await art.load(`${base}/big.bin`, 100) === null, 'over 8 MiB with Content-Length');
    check(await art.load(`${base}/chunked.bin`, 100) === null, 'over 8 MiB without Content-Length');
    check(await art.load(`${base}/nothing`, 100) === null, '404');
    check(await art.load(`${base}/nothing`, 100) === null, '404 again');
    check(hits['/nothing'] === 2, 'failed load caches nothing');
    check(await art.load(`${base}/redirect`, 100) === null, 'redirect to file: refused');
    check(await art.load(`${base}/redirect-loop`, 100) === null, 'redirect loop stopped');
    check(await art.load(`${base}/html.png`, 100) === null, 'text/html refused');

    // Default SSRF / local-network policy blocks loopback, private, link-local,
    // IPv4-mapped IPv6, userinfo, and private redirects with 0 server hits.
    const hitsBeforeSsrf = hits['/ok.png'] ?? 0;
    const strictArt = new Artwork({timeoutMs: 500});
    const port = server.get_uris()[0].get_port();
    for (const u of [
        `http://127.0.0.1:${port}/ok.png`,
        `http://localhost:${port}/ok.png`,
        `http://[::1]:${port}/ok.png`,
        `http://[::ffff:127.0.0.1]:${port}/ok.png`,
        `http://user:pass@127.0.0.1:${port}/ok.png`,
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/a.png',
        'http://172.16.0.1/a.png',
        'http://192.168.1.1/a.png',
        'http://100.64.0.1/a.png',
        'http://0.0.0.0/a.png',
        'http://[fc00::1]/a.png',
        'http://[fe80::1]/a.png',
    ])
        check(await strictArt.load(u, 100) === null, `default blocks local/private ${u}`);
    check((hits['/ok.png'] ?? 0) === hitsBeforeSsrf, 'blocked local requests never hit server');
    strictArt.destroy();

    const redirectGuard = new Artwork({
        isAllowedAddress: addr => addr.to_string() === '127.0.0.1',
    });
    check(await redirectGuard.load(`${base}/redirect-loopback`, 100) === null,
        'redirect to disallowed IP is blocked');
    check((hits['/ok.png'] ?? 0) === hitsBeforeSsrf, 'blocked redirect target never hit server');
    redirectGuard.destroy();

    // Custom resolver resolving a domain to a public IP passes default IP policy;
    // resolving to loopback is rejected before hitting the server.
    let publicAllowed = false;
    const origResolverArt = new Artwork({
        resolver: {
            lookup_by_name_async(_host, _c, cb) {
                cb(null, {});
            },
            lookup_by_name_finish() {
                return [Gio.InetAddress.new_from_string('93.184.216.34')];
            },
        },
        session: {
            send_async(msg, _p, _c, cb) {
                publicAllowed = msg.get_uri().get_host() === 'public.example';
                cb(null, {});
            },
            send_finish() {
                throw new Error('stub');
            },
        },
    });
    await origResolverArt.load('https://public.example/art.png', 100);
    check(publicAllowed, 'resolved public IP passes default address check');
    origResolverArt.destroy();

    // https -> http redirect downgrade is rejected before contacting the target.
    let downgradeCalls = 0;
    const downgradeArt = new Artwork({
        resolver: {
            lookup_by_name_async(_host, _c, cb) {
                cb(null, {});
            },
            lookup_by_name_finish() {
                return [Gio.InetAddress.new_from_string('93.184.216.34')];
            },
        },
        session: {
            send_async(msg, _p, _c, cb) {
                downgradeCalls++;
                msg.get_response_headers().append('Location', 'http://public.example/ok.png');
                msg.get_status = () => Soup.Status.FOUND;
                cb(null, {});
            },
            send_finish() {
                return null;
            },
        },
    });
    check(await downgradeArt.load('https://public.example/start.png', 100) === null &&
        downgradeCalls === 1, 'https -> http redirect downgrade blocked');
    downgradeArt.destroy();

    // Thumbnailer fallback path (without gdk-pixbuf-thumbnailer binary).
    const fallbackArt = new Artwork({thumbnailer: null});
    const fbOk = await fallbackArt.load(fileUrl('a.png'), 100);
    check(fbOk && fbOk.pixbuf.get_width() === 100 && fbOk.pixbuf.get_height() === 67,
        'no-thumbnailer fallback scales small image');
    write('over-fallback.png', hostilePng(2000, 1500));
    check(await fallbackArt.load(fileUrl('over-fallback.png'), 100) === null,
        'no-thumbnailer fallback rejects over 2 MP');

    // Small images can skip the thumbnailer process. `false` stands in for a
    // thumbnailer that always fails, so only an in-process decode succeeds.
    const failingThumbs = new Artwork({thumbnailer: 'false'});
    check(await failingThumbs.load(fileUrl('a.png'), 100) === null,
        'large images still go through the thumbnailer');
    failingThumbs.destroy();
    const inlineArt = new Artwork({thumbnailer: 'false', inlinePixels: 640 * 640,
        palette: false, cacheLimit: 0});
    const inlineOk = await inlineArt.load(fileUrl('a.png'), 100);
    check(inlineOk?.pixbuf.get_width() === 100 && inlineOk.palette === null,
        'small images decode in-process, without a palette when not wanted');
    check(inlineArt._cache.size === 0, 'a cache limit of 0 keeps nothing');
    check(await inlineArt.load(fileUrl('over-fallback.png'), 100) === null,
        'inline decoding never exceeds the in-process pixel limit');
    inlineArt.destroy();

    // Polyglot PNG/AVIF header & malformed JPEG segment length < 2 rejected.
    const polyglot = new Uint8Array([
        0x00, 0x50, 0x4e, 0x47, 0x66, 0x74, 0x79, 0x70,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    write('polyglot.png', polyglot);
    check(await art.load(fileUrl('polyglot.png'), 100) === null, 'polyglot rejected with thumbnailer');
    check(await fallbackArt.load(fileUrl('polyglot.png'), 100) === null, 'polyglot rejected in fallback');
    write('bad-seg.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]));
    check(await art.load(fileUrl('bad-seg.jpg'), 100) === null, 'jpeg segment length < 2 rejected');
    const rawJpg = encode(makePixbuf(120, 120), 'jpeg');
    const paddedJpg = new Uint8Array(rawJpg.length + 128);
    paddedJpg.set(rawJpg, 0);
    write('padded.jpg', paddedJpg);
    const paddedRes = await art.load(fileUrl('padded.jpg'), 100);
    check(paddedRes !== null && paddedRes.pixbuf.get_width() === 100,
        'valid jpeg with >64 bytes trailing padding after EOI loads');
    fallbackArt.destroy();

    // DNS rebinding / pre-request network-event aborts before HTTP send.
    const FakeSock = GObject.registerClass(class FakeSock extends Gio.SimpleIOStream {
        constructor(ip, port = 443) {
            super({
                input_stream: Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(new Uint8Array(0))),
                output_stream: Gio.MemoryOutputStream.new_resizable(),
            });
            this._ip = ip;
            this._port = port;
        }

        get_remote_address() {
            return new Gio.InetSocketAddress({
                address: Gio.InetAddress.new_from_string(this._ip),
                port: this._port,
            });
        }
    });
    const FakeTls = GObject.registerClass({
        Properties: {
            'base-io-stream': GObject.ParamSpec.object(
                'base-io-stream', 'base', 'base', GObject.ParamFlags.READABLE, Gio.IOStream),
        },
    }, class FakeTls extends Gio.SimpleIOStream {
        constructor(base) {
            super({
                input_stream: Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(new Uint8Array(0))),
                output_stream: Gio.MemoryOutputStream.new_resizable(),
            });
            this._base = base;
        }

        get base_io_stream() {
            return this._base;
        }
    });

    let rebindRequests = 0;
    const rebindArt = new Artwork({
        resolver: {
            lookup_by_name_async(_host, _c, cb) {
                cb(null, {});
            },
            lookup_by_name_finish() {
                return [Gio.InetAddress.new_from_string('93.184.216.34')];
            },
        },
        session: {
            send_async(msg, _p, cancellable, cb) {
                msg.emit('network-event', Gio.SocketClientEvent.CONNECTING,
                    new FakeSock('127.0.0.1', 80));
                if (!cancellable.is_cancelled())
                    rebindRequests++;
                cb(null, {});
            },
            send_finish() {
                return null;
            },
        },
    });
    check(await rebindArt.load('https://rebind.example/art.png', 100) === null &&
        rebindRequests === 0, 'network-event aborts disallowed peer before HTTP send');
    rebindArt.destroy();

    // Wrapped TLS connection exposes peer via base_io_stream on network-event.
    const testTlsWrap = async (ip, expectAllowed) => {
        let passed = false;
        const wrapArt = new Artwork({
            resolver: {
                lookup_by_name_async(_host, _c, cb) {
                    cb(null, {});
                },
                lookup_by_name_finish() {
                    return [Gio.InetAddress.new_from_string('93.184.216.34')];
                },
            },
            session: {
                send_async(msg, _p, cancellable, cb) {
                    msg.emit('network-event', Gio.SocketClientEvent.CONNECTED,
                        new FakeTls(new FakeSock(ip)));
                    passed = !cancellable.is_cancelled();
                    cb(null, {});
                },
                send_finish() {
                    return null;
                },
            },
        });
        wrapArt._ownSession = true;
        await wrapArt.load('https://tls.example/art.png', 100);
        wrapArt._ownSession = false;
        wrapArt.destroy();
        check(passed === expectAllowed,
            `wrapped network-event CONNECTED (${ip}) allowed=${passed} (expected ${expectAllowed})`);
    };
    await testTlsWrap('93.184.216.34', true);
    await testTlsWrap('127.0.0.1', false);

    // Unusual input
    for (const u of ['ftp://127.0.0.1/a.png', 'data:image/png;base64,AAAA', 'javascript:1', '',
        'file://example.com/etc/hostname', 'http:///x.png', 'resource:///a', 'smb://h/a', 'not a url',
        'gopher://x/', 'HTTP://', null, undefined, 42, {}]) {
        check(await art.load(u, 100) === null, `unusual input ${String(u)}`);
    }
    for (const s of [0, -5, NaN, 1.5, '100', undefined])
        check(await art.load(fileUrl('a.png'), s) === null, `bad size ${String(s)}`);
    art.destroy();

    // Time limit
    art = new Artwork({timeoutMs: 300, isAllowedAddress: ALLOW_LOCAL_IN_TEST});
    t = now();
    check(await art.load(`${base}/slow`, 100) === null, 'slow server times out');
    const took = now() - t;
    check(took >= 250 && took < 3000, `time limit honoured (${Math.round(took)} ms)`);
    check(art._job === null, 'timer source removed after timeout');
    art.destroy();

    // Latest wins
    art = new Artwork({isAllowedAddress: ALLOW_LOCAL_IN_TEST});
    const first = art.load(`${base}/slow`, 100);
    await sleep(50);
    const second = art.load(fileUrl('a.png'), 100);
    const [r1, r2] = await Promise.all([first, second]);
    check(r1 === null && r2 !== null, 'newer load wins, older gets null');
    const third = art.load(`${base}/slow`, 100);
    await sleep(50);
    const fourth = art.load(fileUrl('a.png'), 100);   // cached
    check(await third === null && await fourth !== null, 'cache hit also cancels older load');
    art.destroy();

    // Destroy during a load
    art = new Artwork({isAllowedAddress: ALLOW_LOCAL_IN_TEST});
    const pending = art.load(`${base}/slow`, 100);
    await sleep(50);
    art.destroy();
    art.destroy();
    check(await pending === null, 'destroy cancels a load');
    check(await art.load(fileUrl('a.png'), 100) === null, 'load after destroy');
    check(art._job === null, 'no source left after destroy');

    // Injected session is not aborted
    let aborted = false;
    const session = new Soup.Session();
    const realAbort = session.abort.bind(session);
    session.abort = () => {
        aborted = true;
        realAbort();
    };
    art = new Artwork({session, isAllowedAddress: ALLOW_LOCAL_IN_TEST});
    check(await art.load(`${base}/ok.png`, 80) !== null, 'injected session works');
    art.destroy();
    check(!aborted, 'injected session left alone');
    realAbort();

    // Cache
    art = new Artwork({isAllowedAddress: ALLOW_LOCAL_IN_TEST});
    const hitsBefore = hits['/ok.png'];
    const c1 = await art.load(`${base}/ok.png`, 100);
    const c2Promise = art.load(`${base}/ok.png`, 100);
    let sync = true;
    const c2 = await c2Promise.then(v => ({v, wasSync: sync}));
    sync = false;
    check(c1 === c2.v && hits['/ok.png'] === hitsBefore + 1, 'cache hit, no new request');
    let order = 'sync';
    const p = art.load(`${base}/ok.png`, 100).then(() => {
        order = 'later';
    });
    check(order === 'sync', 'cache hit resolves asynchronously');
    await p;
    const other = await art.load(`${base}/ok.png`, 60);
    check(other !== c1 && other.pixbuf.get_width() === 60, 'size is part of the key');
    art.destroy();

    art = new Artwork();
    await art.load(fileUrl('d.png'), 50);
    await art.load(fileUrl('e.png'), 50);
    await art.load(fileUrl('d.png'), 50);      // d is now newest
    await art.load(fileUrl('f.png'), 50);      // evicts e
    for (const n of ['d', 'e', 'f'])
        GLib.unlink(`${dir}/${n}.png`);
    check(await art.load(fileUrl('d.png'), 50) !== null, 'recently used kept');
    check(await art.load(fileUrl('f.png'), 50) !== null, 'newest kept');
    check(await art.load(fileUrl('e.png'), 50) === null, 'least recently used evicted');
    check(art._cache.size <= 2, 'cache holds at most two');
    art.destroy();

    // Main loop stays responsive during a large decode
    const big = new Uint8Array(5000 * 5000 * 3);
    for (let y = 0; y < 5000; y++) {
        const o = y * 15000;
        for (let x = 0; x < 5000; x++) {
            big[o + x * 3] = ((x >> 4) ^ (y >> 4)) & 0xf0;
            big[o + x * 3 + 1] = (y >> 5) & 0xff;
            big[o + x * 3 + 2] = (x >> 5) & 0xff;
        }
    }
    const bigPb = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(big), GdkPixbuf.Colorspace.RGB,
        false, 8, 5000, 5000, 15000);
    const bigPng = encode(bigPb, 'png');
    write('big5000.png', bigPng);
    const syncStart = now();
    GdkPixbuf.Pixbuf.new_from_file_at_scale(`${dir}/big5000.png`, 512, 512, true);
    const syncMs = now() - syncStart;
    art = new Artwork();
    let last = now(), maxGap = 0, ticks = 0;
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
        const n = now();
        maxGap = Math.max(maxGap, n - last);
        last = n;
        ticks++;
        return GLib.SOURCE_CONTINUE;
    });
    const loadStart = now();
    r = await art.load(fileUrl('big5000.png'), 512);
    const loadMs = now() - loadStart;
    GLib.source_remove(timer);
    art.destroy();
    check(r && r.pixbuf.get_width() === 512 && r.pixbuf.get_height() === 512, '5000x5000 scaled');
    check(bigPng.length < 8 * 1024 * 1024, `test image fits the byte limit (${bigPng.length})`);
    check(maxGap < 100, `main loop gap ${maxGap.toFixed(1)} ms`);
    print(`main loop: largest gap ${maxGap.toFixed(1)} ms over ${ticks} ticks; load ${loadMs.toFixed(0)} ms; ` +
        `same decode on main thread ${syncMs.toFixed(0)} ms; file ${(bigPng.length / 1048576).toFixed(1)} MiB`);
}

const loop = GLib.MainLoop.new(null, false);
main().catch(e => {
    failures++;
    print(`FAIL: exception ${e} ${e.stack ?? ''}`);
}).finally(() => {
    for (const m of held)
        server.unpause_message(m);
    server.disconnect();
    try {
        removeTree(dir);
    } catch (e) {
        print(`cleanup: ${e.message}`);
    }
    loop.quit();
});
loop.run();
print(`artwork: ${checks - failures}/${checks} checks passed`);
System.exit(failures > 0 ? 1 : 0);
