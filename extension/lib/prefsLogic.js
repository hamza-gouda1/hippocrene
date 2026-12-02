// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

export const MOTION_OPTIONS = ['full', 'calm'];
export const TITLE_WIDTH_MIN = 80;
export const TITLE_WIDTH_MAX = 320;
export const TITLE_WIDTH_DEFAULT = 148;

export const CONFLICT_SCHEMAS = [
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    'org.gnome.settings-daemon.plugins.media-keys',
];

export const MODIFIER_KEY_NAMES = new Set([
    'Shift_L', 'Shift_R',
    'Control_L', 'Control_R',
    'Alt_L', 'Alt_R',
    'Meta_L', 'Meta_R',
    'Super_L', 'Super_R',
    'Hyper_L', 'Hyper_R',
    'ISO_Level3_Shift',
    'Caps_Lock', 'Num_Lock', 'Scroll_Lock', 'Mode_switch',
]);

const BARE_REJECTED_KEYS = new Set([
    'Escape', 'Tab', 'ISO_Left_Tab', 'Return', 'KP_Enter', 'space', 'BackSpace',
]);

const MOD_ORDER = ['Control', 'Alt', 'Shift', 'Super', 'Hyper'];
const MOD_ALIASES = {
    primary: 'Control',
    ctrl: 'Control',
    control: 'Control',
    alt: 'Alt',
    mod1: 'Alt',
    shift: 'Shift',
    super: 'Super',
    mod4: 'Super',
    meta: 'Super',
    hyper: 'Hyper',
};

export function motionToIndex(value) {
    return value === 'calm' ? 1 : 0;
}

export function indexToMotion(index) {
    return index === 1 ? 'calm' : 'full';
}

export function clampTitleWidth(value) {
    if (!Number.isFinite(value))
        return TITLE_WIDTH_DEFAULT;
    return Math.min(TITLE_WIDTH_MAX, Math.max(TITLE_WIDTH_MIN, Math.round(value)));
}

/**
 * Normalizes a GTK/GNOME accelerator string into canonical `<Control><Alt>...key`
 * form for case- and alias-insensitive conflict comparison.
 */
export function normalizeAccel(accel) {
    if (typeof accel !== 'string')
        return '';
    const trimmed = accel.trim();
    if (!trimmed || trimmed.toLowerCase() === 'disabled')
        return '';
    const mods = new Set();
    let rest = trimmed;
    while (rest.startsWith('<')) {
        const match = rest.match(/^<([^<>]+)>/);
        if (!match)
            return '';
        const canonical = MOD_ALIASES[match[1].trim().toLowerCase()];
        if (!canonical)
            return '';
        mods.add(canonical);
        rest = rest.slice(match[0].length);
    }
    const key = rest.trim();
    if (!key || key.includes('<') || key.includes('>') || /\s/.test(key))
        return '';
    if (MODIFIER_KEY_NAMES.has(key))
        return '';
    const prefix = MOD_ORDER.filter(m => mods.has(m)).map(m => `<${m}>`).join('');
    return `${prefix}${key.toLowerCase()}`;
}

/** Validates a captured key press so typing or bare navigation keys are never stolen. */
export function isValidShortcut(keyName, mods = {}) {
    if (typeof keyName !== 'string' || !keyName)
        return {valid: false, reason: 'Press a key together with Ctrl, Alt, or Super.'};
    if (MODIFIER_KEY_NAMES.has(keyName))
        return {valid: false, reason: 'Press a non-modifier key along with the modifier.'};
    const hasPrimary = Boolean(mods.ctrl || mods.alt || mods.superKey);
    if (!hasPrimary) {
        if (BARE_REJECTED_KEYS.has(keyName))
            return {valid: false, reason: 'Include Ctrl, Alt, or Super with that key.'};
        return {valid: false, reason: 'Include Ctrl, Alt, or Super so regular typing keeps working.'};
    }
    return {valid: true, reason: ''};
}

export function humanizeKeyName(_schema, key) {
    if (typeof key !== 'string' || !key)
        return '';
    const spaced = key.replace(/-/g, ' ').trim();
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Finds GNOME keybindings whose normalized accelerator equals `accel`. */
export function findShortcutConflicts(accel, entries) {
    const target = normalizeAccel(accel);
    if (!target || !Array.isArray(entries))
        return [];
    const out = [];
    for (const entry of entries) {
        const list = Array.isArray(entry?.accels) ? entry.accels : [];
        const matched = list.find(raw => normalizeAccel(raw) === target);
        if (matched !== undefined) {
            out.push({
                schema: entry.schema ?? '',
                key: entry.key ?? '',
                label: entry.label || humanizeKeyName(entry.schema, entry.key),
                accel: matched,
            });
        }
    }
    return out;
}

/** Collects `'as'` keybinding entries (and custom media-keys bindings) safely. */
export function collectGnomeKeybindings(schemaSource, makeSettings) {
    const entries = [];
    if (!schemaSource || typeof makeSettings !== 'function')
        return entries;

    for (const schemaId of CONFLICT_SCHEMAS) {
        let schemaObj = null;
        try {
            schemaObj = schemaSource.lookup(schemaId, true);
        } catch (_e) {
            schemaObj = null;
        }
        if (!schemaObj)
            continue;
        let settings = null;
        try {
            settings = makeSettings(schemaId);
        } catch (_e) {
            continue;
        }
        for (const key of schemaObj.list_keys()) {
            try {
                const keyObj = schemaObj.get_key(key);
                if (keyObj?.get_value_type?.()?.dup_string?.() !== 'as')
                    continue;
                entries.push({
                    schema: schemaId,
                    key,
                    label: humanizeKeyName(schemaId, key),
                    accels: settings.get_strv(key),
                });
            } catch (_e) {
                // Skip unreadable or non-string-array keys cleanly.
            }
        }
        if (schemaId === 'org.gnome.settings-daemon.plugins.media-keys' &&
            schemaObj.has_key?.('custom-keybindings')) {
            try {
                const customSchema = schemaSource.lookup(
                    'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding', true);
                if (!customSchema)
                    continue;
                for (const path of settings.get_strv('custom-keybindings')) {
                    try {
                        const cs = makeSettings(
                            'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding', path);
                        const binding = cs.get_string('binding');
                        const name = cs.get_string('name');
                        if (binding) {
                            entries.push({
                                schema: 'custom-keybinding',
                                key: path,
                                label: name || path,
                                accels: [binding],
                            });
                        }
                    } catch (_e) {
                        // Ignore broken custom keybinding path.
                    }
                }
            } catch (_e) {
                // Ignore custom keybindings lookup error.
            }
        }
    }
    return entries;
}

export function helperStatus(path, {isRegular, isExecutable} = {}) {
    if (typeof path !== 'string' || !path)
        return {installed: false, path: '', reason: 'missing'};
    if (!isRegular?.(path))
        return {installed: false, path, reason: 'missing'};
    if (!isExecutable?.(path))
        return {installed: false, path, reason: 'not-executable'};
    return {installed: true, path, reason: 'ok'};
}
