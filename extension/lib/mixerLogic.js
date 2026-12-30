// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure: no GObject imports, runs under plain gjs.

const GENERIC_PORTS = new Set([
    'headset', 'headphones', 'handsfree',
    'analog output', 'digital output', 'line out',
]);

/**
 * Produces both the compact single-line label for the card (`chipLabel`) and
 * the disambiguated label (`listLabel`) shown inside the output switcher.
 */
export function formatOutputLabel({description = '', origin = ''} = {}) {
    const desc = typeof description === 'string' ? description.trim() : '';
    const orig = typeof origin === 'string' ? origin.trim() : '';

    let listLabel = desc || orig;
    if (desc && orig && desc.toLowerCase() !== orig.toLowerCase() &&
        !desc.toLowerCase().includes(orig.toLowerCase()))
        listLabel = `${desc} – ${orig}`;

    let chipLabel = desc || orig;
    if (desc && orig && GENERIC_PORTS.has(desc.toLowerCase()) &&
        !/^built-in audio/i.test(orig))
        chipLabel = orig;

    return {chipLabel, listLabel};
}

/**
 * Orders symbolic icon fallbacks for an audio output device, preferring an
 * explicit device icon name before falling back by form factor or port.
 */
export function outputIconCandidates({iconName = '', formFactor = '', portName = ''} = {}) {
    const candidates = [];
    const add = name => {
        if (name && !candidates.includes(name))
            candidates.push(name);
    };

    const raw = typeof iconName === 'string' ? iconName.trim() : '';
    if (raw) {
        add(raw.endsWith('-symbolic') ? raw : `${raw}-symbolic`);
        add(raw);
    }

    const ff = typeof formFactor === 'string' ? formFactor.toLowerCase() : '';
    const port = typeof portName === 'string' ? portName.toLowerCase() : '';
    if (ff === 'headset' || port.includes('headset')) {
        add('audio-headset-symbolic');
    } else if (ff === 'headphone' || port.includes('headphone')) {
        add('audio-headphones-symbolic');
    } else if (ff === 'hdmi' || port.includes('hdmi')) {
        add('video-display-symbolic');
        add('audio-card-symbolic');
    }

    add('audio-speakers-symbolic');
    return candidates;
}

/**
 * Maps an audio output's metadata to a compact hairline icon kind:
 * `'headset' | 'headphones' | 'display' | 'speaker'`.
 */
export function outputIconKind({iconName = '', formFactor = '', portName = ''} = {}) {
    const raw = typeof iconName === 'string' ? iconName.toLowerCase() : '';
    const ff = typeof formFactor === 'string' ? formFactor.toLowerCase() : '';
    const port = typeof portName === 'string' ? portName.toLowerCase() : '';
    const combined = `${raw} ${ff} ${port}`;
    if (combined.includes('headset') || combined.includes('handsfree'))
        return 'headset';
    if (combined.includes('headphone'))
        return 'headphones';
    if (combined.includes('hdmi') || combined.includes('display') ||
        combined.includes('tv') || combined.includes('monitor'))
        return 'display';
    return 'speaker';
}
