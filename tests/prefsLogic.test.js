// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {
    TITLE_WIDTH_DEFAULT, TITLE_WIDTH_MAX, TITLE_WIDTH_MIN, clampTitleWidth,
    collectGnomeKeybindings, findShortcutConflicts, helperStatus,
    humanizeKeyName, indexToMotion, isValidShortcut, motionToIndex,
    normalizeAccel,
} from '../extension/lib/prefsLogic.js';
import {check, equal, finish} from './support/check.js';

// Motion and title width helpers
equal(motionToIndex('full'), 0, 'full maps to 0');
equal(motionToIndex('calm'), 1, 'calm maps to 1');
equal(motionToIndex('unexpected'), 0, 'unknown motion falls back to 0');
equal(indexToMotion(0), 'full', '0 maps to full');
equal(indexToMotion(1), 'calm', '1 maps to calm');

equal(clampTitleWidth(148), 148, 'keeps in-range width');
equal(clampTitleWidth(20), TITLE_WIDTH_MIN, 'clamps below minimum');
equal(clampTitleWidth(999), TITLE_WIDTH_MAX, 'clamps above maximum');
equal(clampTitleWidth(NaN), TITLE_WIDTH_DEFAULT, 'NaN falls back to default');

// Accelerator normalization
equal(normalizeAccel('<Primary>p'), '<Control>p', 'Primary maps to Control');
equal(normalizeAccel('<Ctrl>P'), '<Control>p', 'Ctrl alias and case normalized');
equal(normalizeAccel('<Mod1><Control>P'), '<Control><Alt>p', 'Modifier order canonicalized');
equal(normalizeAccel('  <Super><Shift>M  '), '<Shift><Super>m', 'canonical order Shift before Super');
equal(normalizeAccel('disabled'), '', 'disabled normalizes empty');
equal(normalizeAccel(''), '', 'empty normalizes empty');
equal(normalizeAccel('<Control'), '', 'malformed bracket rejected');
equal(normalizeAccel('<Unknown>p'), '', 'unknown modifier rejected');
equal(normalizeAccel('<Control>Control_L'), '', 'modifier-only key rejected');

// Shortcut validation
check(!isValidShortcut('', {ctrl: true}).valid, 'empty key rejected');
check(!isValidShortcut('Control_L', {ctrl: true}).valid, 'modifier key rejected');
check(!isValidShortcut('p', {}).valid, 'bare letter rejected');
check(!isValidShortcut('Escape', {}).valid, 'bare Escape rejected');
check(!isValidShortcut('Return', {}).valid, 'bare Return rejected');
check(!isValidShortcut('space', {}).valid, 'bare space rejected');
check(!isValidShortcut('BackSpace', {}).valid, 'bare BackSpace rejected');
check(!isValidShortcut('p', {shift: true}).valid, 'Shift-only letter rejected');
check(isValidShortcut('p', {ctrl: true, alt: true}).valid, 'Ctrl+Alt+p accepted');
check(isValidShortcut('m', {superKey: true}).valid, 'Super+m accepted');
check(isValidShortcut('m', {ctrl: true, shift: true}).valid, 'Ctrl+Shift+m accepted');
check(isValidShortcut('F10', {alt: true}).valid, 'Alt+F10 accepted');

// Conflict matching
{
    const entries = [
        {schema: 'org.gnome.desktop.wm.keybindings', key: 'panel-run-dialog', accels: ['<Alt>F2']},
        {schema: 'org.gnome.shell.keybindings', key: 'toggle-message-tray', accels: ['<Super>v', '<Super>m']},
        {schema: 'org.gnome.shell.keybindings', key: 'empty-binding', accels: ['disabled', '']},
        {schema: 'org.gnome.settings-daemon.plugins.media-keys', key: 'custom', label: 'Old player', accels: ['<Control><Mod1>P']},
    ];
    equal(findShortcutConflicts('', entries), [], 'cleared shortcut has no conflicts');
    equal(findShortcutConflicts('disabled', entries), [], 'disabled shortcut has no conflicts');
    equal(findShortcutConflicts('<Super>x', entries), [], 'unused shortcut has no conflicts');

    const c1 = findShortcutConflicts('<Primary><Alt>p', entries);
    equal(c1.length, 1, 'finds alias-equivalent conflict');
    equal(c1[0].label, 'Old player', 'preserves readable label');

    const c2 = findShortcutConflicts('<alt>f2', entries);
    equal(c2.length, 1, 'finds WM conflict case-insensitively');
    equal(c2[0].label, humanizeKeyName('org.gnome.desktop.wm.keybindings', 'panel-run-dialog'),
        'humanizes key name when label absent');
}

// Schema collection
{
    const schemas = {
        'org.gnome.desktop.wm.keybindings': {
            keys: {
                'panel-run-dialog': {type: 'as', value: ['<Alt>F2']},
                'focus-mode': {type: 's', value: 'click'},
            },
        },
        'org.gnome.settings-daemon.plugins.media-keys': {
            keys: {
                'custom-keybindings': {type: 'as', value: ['/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/']},
                'volume-up': {type: 'as', value: ['AudioRaiseVolume']},
            },
        },
        'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding': {
            keys: {
                binding: {type: 's', value: '<Control><Alt>p'},
                name: {type: 's', value: 'Media Popup'},
            },
        },
    };
    const fakeSource = {
        lookup(id) {
            const def = schemas[id];
            if (!def)
                return null;
            return {
                list_keys: () => Object.keys(def.keys),
                has_key: k => Object.hasOwn(def.keys, k),
                get_key: k => ({
                    get_value_type: () => ({dup_string: () => def.keys[k].type}),
                }),
            };
        },
    };
    const fakeMakeSettings = (id, _path) => {
        const def = schemas[id];
        return {
            get_strv: k => def.keys[k].value,
            get_string: k => def.keys[k].value,
        };
    };
    const collected = collectGnomeKeybindings(fakeSource, fakeMakeSettings);
    equal(collected.length, 4, 'collects string-array keys and custom binding while skipping non-as');
    const matches = findShortcutConflicts('<Primary><Mod1>p', collected);
    equal(matches.map(m => m.label), ['Media Popup'], 'matches custom keybinding cleanly');
}

// Helper status
equal(helperStatus('', {isRegular: () => true, isExecutable: () => true}).reason, 'missing',
    'empty path reported missing');
equal(helperStatus('/tmp/missing', {isRegular: () => false, isExecutable: () => false}),
    {installed: false, path: '/tmp/missing', reason: 'missing'}, 'missing file detected');
equal(helperStatus('/tmp/nonexec', {isRegular: () => true, isExecutable: () => false}),
    {installed: false, path: '/tmp/nonexec', reason: 'not-executable'}, 'non-executable detected');
equal(helperStatus('/tmp/ok', {isRegular: () => true, isExecutable: () => true}),
    {installed: true, path: '/tmp/ok', reason: 'ok'}, 'installed helper detected');

finish('prefsLogic');
