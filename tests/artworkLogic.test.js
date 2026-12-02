// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {test, assert, eq, run, loadLib} from './support/kit.js';

const {
    isAllowedContentType, isAllowedWebUri, isPublicIp, isPublicIpBytes,
    isRedirectStatus, parseIpBytes,
} = await loadLib('artworkLogic.js');

const ip = s => parseIpBytes(Gio.InetAddress.new_from_string(s)?.to_string() ?? s);

test('public IPv4 addresses are allowed and special ranges are blocked', () => {
    for (const addr of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '151.101.1.69', '172.32.0.1', '100.128.0.1'])
        assert(isPublicIpBytes(ip(addr)), `${addr} should be public`);

    for (const addr of [
        '0.0.0.0', '0.1.2.3',
        '10.0.0.1', '10.255.255.254',
        '100.64.0.1', '100.127.255.254',
        '127.0.0.1', '127.255.0.1',
        '169.254.169.254', '169.254.0.1',
        '172.16.0.1', '172.31.255.254',
        '192.0.0.1', '192.0.2.1',
        '192.168.0.1', '192.168.1.254',
        '198.18.0.1', '198.19.255.254',
        '198.51.100.1', '203.0.113.5',
        '224.0.0.1', '239.255.255.250',
        '240.0.0.1', '255.255.255.255',
    ])
        assert(!isPublicIpBytes(ip(addr)), `${addr} must be blocked`);
});

test('public IPv6 addresses are allowed and special/mapped ranges are blocked', () => {
    for (const addr of ['2606:4700:4700::1111', '2a00:1450:4001:830::200e', '2001:4860:4860::8888'])
        assert(isPublicIpBytes(ip(addr)), `${addr} should be public`);

    for (const addr of [
        '::', '::1',
        'fc00::1', 'fd12:3456:789a::1',
        'fe80::1', 'febf::1',
        'fec0::1',
        'ff02::1',
        '100::1',
        '2001:db8::1',
        '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:192.168.1.1',
        '::127.0.0.1', '::10.0.0.1', '::8.8.8.8',
        '64:ff9b::127.0.0.1', '64:ff9b::10.0.0.1',
        '64:ff9b:1::192.168.0.1', '64:ff9b:1::1.1.1.1', '64:ff9b:1:7f00:0001::1.1.1.1',
        '2001::1', '2001:0:4136:e378::1',
        '2001:2::1',
        '2001:10::1', '2001:20::1',
        '2002:7f00:0001::1', '2002:0a00:0001::1',
        '3fff::1', '4000::1', 'fe00::1',
    ])
        assert(!isPublicIpBytes(ip(addr)), `${addr} must be blocked`);

    assert(isPublicIpBytes(ip('::ffff:8.8.8.8')), 'mapped public IPv4 is allowed');
    assert(isPublicIp('93.184.216.34') && !isPublicIp('127.0.0.1') && !isPublicIp('fe80::1%eth0'));
    assert(!isPublicIpBytes(null));
    assert(!isPublicIpBytes(new Uint8Array([1, 2, 3])));
});

test('web URI validation enforces http/https, host and no userinfo', () => {
    const uri = s => GLib.Uri.parse(s, GLib.UriFlags.NONE);
    assert(isAllowedWebUri(uri('https://example.com/art.png')));
    assert(isAllowedWebUri(uri('http://example.com:8080/art.png')));
    assert(!isAllowedWebUri(uri('file:///tmp/a.png')));
    assert(!isAllowedWebUri(uri('https://user:pass@example.com/art.png')));
    assert(!isAllowedWebUri(uri('https://user@example.com/art.png')));
    assert(!isAllowedWebUri(uri('http:///no-host.png')));
    assert(!isAllowedWebUri(uri('http://[fe80::1%25eth0]/a.png')));
    assert(!isAllowedWebUri(uri('http://[2001:4860:4860::8888%25eth0]/a.png')));
    assert(!isAllowedWebUri(null));
});

test('redirect and content-type checks', () => {
    for (const c of [301, 302, 303, 307, 308])
        assert(isRedirectStatus(c));
    for (const c of [200, 204, 304, 404])
        assert(!isRedirectStatus(c));

    assert(isAllowedContentType(null));
    assert(isAllowedContentType(''));
    assert(isAllowedContentType('image/png'));
    assert(isAllowedContentType('IMAGE/JPEG; charset=utf-8'));
    assert(isAllowedContentType('application/octet-stream'));
    assert(!isAllowedContentType('text/html; charset=utf-8'));
    assert(!isAllowedContentType('text/plain'));
    assert(!isAllowedContentType('application/json'));
});

await run('artworkLogic');
