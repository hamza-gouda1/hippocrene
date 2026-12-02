// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure: no GObject imports, runs under plain gjs.

const BROWSER_ALIASES = Object.freeze({
    chromium: ['chromium-browser'],
    'chromium-browser': ['chromium'],
    'google-chrome': ['google-chrome-stable'],
    'google-chrome-stable': ['google-chrome'],
    brave: ['brave-browser', 'com.brave.Browser'],
    'brave-browser': ['brave', 'com.brave.Browser'],
    firefox: ['org.mozilla.firefox', 'firefox-esr'],
    'firefox-esr': ['firefox'],
    edge: ['microsoft-edge', 'microsoft-edge-stable'],
    'microsoft-edge': ['microsoft-edge-stable'],
});

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';

function _cleanId(value) {
    if (typeof value !== 'string')
        return '';
    return value.trim().replace(/\.desktop$/i, '');
}

function _busBase(busName) {
    if (typeof busName !== 'string' || !busName.startsWith(MPRIS_PREFIX))
        return '';
    const suffix = busName.slice(MPRIS_PREFIX.length);
    return suffix.replace(/\.(instance\d+|instance_[^.]+|pid\d+)$/i, '');
}

function _pushUnique(list, seen, value) {
    if (!value || seen.has(value))
        return;
    seen.add(value);
    list.push(value);
}

function _addSeed(desktopIds, desktopSeen, wmClasses, wmSeen, raw) {
    const clean = _cleanId(raw);
    if (!clean)
        return;
    _pushUnique(wmClasses, wmSeen, clean);
    _pushUnique(desktopIds, desktopSeen, `${clean}.desktop`);

    const lower = clean.toLowerCase();
    if (lower !== clean) {
        _pushUnique(wmClasses, wmSeen, lower);
        _pushUnique(desktopIds, desktopSeen, `${lower}.desktop`);
    }

    if (!lower.includes('.') && !lower.includes('_'))
        _pushUnique(desktopIds, desktopSeen, `${lower}_${lower}.desktop`);

    const aliases = BROWSER_ALIASES[lower];
    if (aliases) {
        for (const alias of aliases) {
            _pushUnique(desktopIds, desktopSeen, `${alias}.desktop`);
            if (!alias.includes('.') && !alias.includes('_'))
                _pushUnique(desktopIds, desktopSeen, `${alias}_${alias}.desktop`);
        }
    }
}

/**
 * Computes ordered `.desktop` ID candidates and startup WM class fallbacks for
 * an MPRIS player or audio stream entry.
 */
export function desktopCandidates({
    desktopEntry = '',
    appId = '',
    busName = '',
    identity = '',
} = {}) {
    const desktopIds = [];
    const desktopSeen = new Set();
    const wmClasses = [];
    const wmSeen = new Set();

    _addSeed(desktopIds, desktopSeen, wmClasses, wmSeen, desktopEntry);
    _addSeed(desktopIds, desktopSeen, wmClasses, wmSeen, appId);
    _addSeed(desktopIds, desktopSeen, wmClasses, wmSeen, _busBase(busName));

    const idName = typeof identity === 'string' ? identity.trim() : '';
    if (idName)
        _pushUnique(wmClasses, wmSeen, idName);

    return {desktopIds, wmClasses};
}

/**
 * Looks up a matching `Shell.App` from exact desktop ID, heuristic basename,
 * or startup WM class. Returns `null` when no desktop app matches.
 */
export function resolveApp(appSystem, info = {}) {
    if (!appSystem)
        return null;
    const {desktopIds, wmClasses} = desktopCandidates(info);
    if (typeof appSystem.lookup_app === 'function') {
        for (const id of desktopIds) {
            const app = appSystem.lookup_app(id);
            if (app)
                return app;
        }
    }
    if (typeof appSystem.lookup_heuristic_basename === 'function') {
        for (const id of desktopIds) {
            const app = appSystem.lookup_heuristic_basename(id);
            if (app)
                return app;
        }
    }
    if (typeof appSystem.lookup_startup_wmclass === 'function') {
        for (const wm of wmClasses) {
            const app = appSystem.lookup_startup_wmclass(wm);
            if (app)
                return app;
        }
    }
    return null;
}

export function canActivateApp(app, canRaise) {
    return Boolean(app) || Boolean(canRaise);
}
