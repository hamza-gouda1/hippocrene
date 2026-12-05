// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Origin matching shared by every network client. Pure, so tests need no display.

function _parseOrigin(url) {
    if (typeof url !== 'string' || !url || /[\s\x00-\x1f\x7f\\#]/.test(url))
        return null;
    const match = /^(https?):\/\/([^/?#]+)(\/[^#]*)?$/i.exec(url);
    if (!match)
        return null;
    const scheme = match[1].toLowerCase();
    const authority = match[2];
    if (authority.includes('@'))
        return null;
    const hostPortMatch = /^(\[[0-9a-fA-F:]+\]|[^:[\]]+)(?::(\d+))?$/.exec(authority);
    if (!hostPortMatch)
        return null;
    const host = hostPortMatch[1].toLowerCase();
    const rawPort = hostPortMatch[2] ?? '';
    let port = rawPort ? Number(rawPort) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))
        return null;
    if ((scheme === 'https' && port === 443) || (scheme === 'http' && port === 80))
        port = null;
    return {
        scheme,
        host,
        port,
        origin: `${scheme}://${host}${port !== null ? `:${port}` : ''}`,
    };
}

export function isAllowedUrl(url, allowedOrigins = []) {
    const parsed = _parseOrigin(url);
    if (!parsed || !Array.isArray(allowedOrigins))
        return false;
    for (const allowed of allowedOrigins) {
        const ref = _parseOrigin(allowed);
        if (!ref)
            continue;
        if (parsed.scheme === ref.scheme && parsed.origin === ref.origin)
            return true;
    }
    return false;
}
