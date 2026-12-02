// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure checks for artwork web URLs and resolved IP addresses. Remote players
// must not steer GNOME Shell into fetching private-network resources.

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function _isPublicIpv4(b) {
    const [x, y, z] = b;
    if (x === 0 || x === 10 || x === 127 || x >= 224)
        return false;
    if (x === 100 && y >= 64 && y <= 127)
        return false;
    if (x === 169 && y === 254)
        return false;
    if (x === 172 && y >= 16 && y <= 31)
        return false;
    if (x === 192 && y === 168)
        return false;
    if (x === 192 && y === 0 && (z === 0 || z === 2))
        return false;
    if (x === 198 && (y === 18 || y === 19))
        return false;
    if (x === 198 && y === 51 && z === 100)
        return false;
    if (x === 203 && y === 0 && z === 113)
        return false;
    return true;
}

function _allZero(bytes, start, end) {
    for (let i = start; i < end; i++) {
        if (bytes[i] !== 0)
            return false;
    }
    return true;
}

function _parseIpv4(str) {
    const parts = str.split('.');
    if (parts.length !== 4)
        return null;
    const out = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
        if (!/^(0|[1-9]\d{0,2})$/.test(parts[i]))
            return null;
        const n = Number(parts[i]);
        if (n > 255)
            return null;
        out[i] = n;
    }
    return out;
}

export function parseIpBytes(str) {
    if (typeof str !== 'string' || str.length === 0)
        return null;
    const zone = str.indexOf('%');
    const clean = zone >= 0 ? str.slice(0, zone) : str;
    if (!clean.includes(':'))
        return _parseIpv4(clean);

    const halves = clean.split('::');
    if (halves.length > 2)
        return null;
    const parseHalf = part => {
        if (part === '')
            return [];
        const tokens = part.split(':');
        const words = [];
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok.includes('.')) {
                if (i !== tokens.length - 1 || (halves.length === 1 && tokens.length === 1))
                    return null;
                const v4 = _parseIpv4(tok);
                if (!v4)
                    return null;
                words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
            } else if (/^[0-9a-fA-F]{1,4}$/.test(tok)) {
                words.push(parseInt(tok, 16));
            } else {
                return null;
            }
        }
        return words;
    };

    const left = parseHalf(halves[0]);
    const right = halves.length === 2 ? parseHalf(halves[1]) : [];
    if (!left || !right)
        return null;
    if (halves.length === 1 && left.length !== 8)
        return null;
    if (halves.length === 2 && left.length + right.length >= 8)
        return null;

    const words = new Uint16Array(8);
    words.set(left, 0);
    words.set(right, 8 - right.length);
    const out = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
        out[i * 2] = words[i] >> 8;
        out[i * 2 + 1] = words[i] & 0xff;
    }
    return out;
}

export function isPublicIp(str) {
    return isPublicIpBytes(parseIpBytes(str));
}

/**
 * Returns true only for globally routable unicast IPv4 (4 bytes) or IPv6
 * (16 bytes) addresses in network byte order.
 */
export function isPublicIpBytes(bytes) {
    if (!bytes)
        return false;
    if (bytes.length === 4)
        return _isPublicIpv4(bytes);
    if (bytes.length !== 16)
        return false;

    const b = bytes;
    // Unspecified (::) and loopback (::1).
    if (_allZero(b, 0, 15) && (b[15] === 0 || b[15] === 1))
        return false;
    // IPv4-mapped (::ffff:0:0/96); block deprecated IPv4-compatible (::0:0/96).
    if (_allZero(b, 0, 10)) {
        if (b[10] === 0xff && b[11] === 0xff)
            return _isPublicIpv4(b.slice(12));
        if (b[10] === 0 && b[11] === 0)
            return false;
    }
    // NAT64 well-known prefix (64:ff9b::/96); block local-use NAT64 (64:ff9b:1::/48).
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
        if (_allZero(b, 4, 12))
            return _isPublicIpv4(b.slice(12));
        if (b[4] === 0x00 && b[5] === 0x01)
            return false;
    }
    // Unique local (fc00::/7), link-local (fe80::/10), deprecated site-local
    // (fec0::/10), and multicast (ff00::/8).
    if ((b[0] & 0xfe) === 0xfc || (b[0] === 0xfe && (b[1] & 0x80) === 0x80) || b[0] === 0xff)
        return false;
    // Discard-only (100::/64).
    if (b[0] === 0x01 && b[1] === 0x00 && _allZero(b, 2, 8))
        return false;
    // Require global unicast prefix 2000::/3, rejecting special/transitional subranges.
    if ((b[0] & 0xe0) !== 0x20)
        return false;
    // Teredo (2001:0000::/32).
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00)
        return false;
    // Benchmarking (2001:0002::/48).
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x02 &&
        b[4] === 0x00 && b[5] === 0x00)
        return false;
    // ORCHID / ORCHIDv2 (2001:0010::/28 and 2001:0020::/28).
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 &&
        ((b[3] & 0xf0) === 0x10 || (b[3] & 0xf0) === 0x20))
        return false;
    // Documentation (2001:0db8::/32).
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8)
        return false;
    // Deprecated 6to4 (2002::/16), which can embed arbitrary IPv4 addresses.
    if (b[0] === 0x20 && b[1] === 0x02)
        return false;
    // RFC 9637 documentation (3fff::/20).
    if (b[0] === 0x3f && b[1] === 0xff && (b[2] & 0xf0) === 0x00)
        return false;
    return true;
}

export function isAllowedWebUri(uri) {
    if (!uri)
        return false;
    const scheme = uri.get_scheme();
    if (scheme !== 'http' && scheme !== 'https')
        return false;
    const host = uri.get_host();
    if (typeof host !== 'string' || host.length === 0 || /[\s%]/.test(host))
        return false;
    if (uri.get_userinfo())
        return false;
    const port = uri.get_port();
    return port === -1 || (port >= 1 && port <= 65535);
}

export function isRedirectStatus(status) {
    return REDIRECT_CODES.has(status);
}

export function isAllowedContentType(headerValue) {
    if (typeof headerValue !== 'string' || headerValue.trim() === '')
        return true;
    const mime = headerValue.split(';')[0].trim().toLowerCase();
    return mime.startsWith('image/') || mime === 'application/octet-stream';
}
