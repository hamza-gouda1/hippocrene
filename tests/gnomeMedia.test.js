// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {GnomeMediaHider, isSupportedSection} from '../extension/lib/gnomeMedia.js';
import {check, equal, finish} from './support/check.js';

class FakeMediaSection {
    constructor({empty = false, allowed = true} = {}) {
        this.empty = empty;
        this.allowed = allowed;
        this.visible = false;
        this.syncCalls = 0;
        this._sync();
    }

    _shouldShow() {
        return !this.empty;
    }

    _sync() {
        this.syncCalls++;
        this.visible = this.allowed && this._shouldShow();
    }
}

function makeSettings(initial = false) {
    let val = initial;
    let nextId = 1;
    const handlers = new Map();
    return {
        get_boolean(key) {
            if (key !== 'hide-gnome-media')
                throw new Error(`unexpected key ${key}`);
            return val;
        },
        set_boolean(key, next) {
            if (key !== 'hide-gnome-media')
                throw new Error(`unexpected key ${key}`);
            if (val === next)
                return;
            val = next;
            for (const fn of [...handlers.values()])
                fn();
        },
        connect(sig, fn) {
            const id = nextId++;
            handlers.set(id, fn);
            return id;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        handlerCount() {
            return handlers.size;
        },
    };
}

// 1. Off by default leaves section untouched.
{
    const section = new FakeMediaSection();
    const other = new FakeMediaSection();
    const settings = makeSettings(false);
    const warnings = [];
    const hider = new GnomeMediaHider({
        settings,
        getSection: () => section,
        warn: m => warnings.push(m),
    });
    check(section.visible === true, 'visible when setting starts false');
    check(!Object.hasOwn(section, '_shouldShow'), 'no own _shouldShow override when disabled');
    equal(warnings, [], 'no warnings when disabled');

    // 2. Enabling hides only this instance, persists across _sync calls, and never mutates prototype.
    settings.set_boolean('hide-gnome-media', true);
    check(section.visible === false, 'section hidden when setting enabled');
    check(Object.hasOwn(section, '_shouldShow'), 'own _shouldShow attached to instance');
    check(other.visible === true && !Object.hasOwn(other, '_shouldShow'),
        'prototype and sibling instances remain untouched');
    section._sync();
    check(section.visible === false, 'stays hidden when GNOME calls _sync on track change');

    // 3. Disabling removes own property and restores visibility faithfully.
    settings.set_boolean('hide-gnome-media', false);
    check(!Object.hasOwn(section, '_shouldShow'), 'own _shouldShow deleted on toggle off');
    check(section.visible === true, 'visibility restored when not empty');

    section.empty = true;
    settings.set_boolean('hide-gnome-media', true);
    check(section.visible === false, 'hidden while empty & enabled');
    settings.set_boolean('hide-gnome-media', false);
    check(section.visible === false, 'restores natural empty=true visibility cleanly');

    section.empty = false;
    settings.set_boolean('hide-gnome-media', true);
    check(section.visible === false, 'hidden before destroy');
    hider.destroy();
    check(!Object.hasOwn(section, '_shouldShow'), 'destroy removes own _shouldShow');
    check(section.visible === true, 'destroy restores visibility');
    equal(settings.handlerCount(), 0, 'destroy disconnects settings listener');
    hider.destroy();
    settings.set_boolean('hide-gnome-media', true);
    check(section.visible === true, 'late settings change after destroy does nothing');
}

// 4. Pre-existing own _shouldShow descriptor is preserved and restored.
{
    const section = new FakeMediaSection();
    const customFn = () => !section.empty;
    Object.defineProperty(section, '_shouldShow', {
        value: customFn,
        configurable: true,
        writable: false,
        enumerable: true,
    });
    const settings = makeSettings(true);
    const hider = new GnomeMediaHider({settings, getSection: () => section, warn: () => {}});
    check(section.visible === false, 'hides section with pre-existing own _shouldShow');
    hider.destroy();
    const desc = Object.getOwnPropertyDescriptor(section, '_shouldShow');
    check(desc?.value === customFn && desc.writable === false && desc.enumerable === true,
        'restores exact pre-existing _shouldShow descriptor');
    check(section.visible === true, 'restores visibility after restoring custom descriptor');
}

// 5. Incompatible internals fail safely, warn, leave no patch, and reset setting to false.
{
    check(!isSupportedSection(null), 'null section rejected');
    check(!isSupportedSection({visible: true, _sync() {}}), 'missing _shouldShow rejected');

    const makeProtoBroken = syncFn => Object.assign(Object.create({
        _shouldShow() {
            return true;
        },
        _sync: syncFn,
    }), {visible: true});

    for (const [label, makeBroken] of [
        ['null section', () => null],
        ['missing _shouldShow', () => ({visible: true, _sync() {}})],
        ['_sync throws', () => makeProtoBroken(() => {
            throw new Error('boom');
        })],
        ['_sync ignores _shouldShow', () => makeProtoBroken(function () {
            this.visible = true;
        })],
    ]) {
        const broken = makeBroken();
        const hadOwn = broken && typeof broken === 'object' && Object.hasOwn(broken, '_shouldShow');
        const settings = makeSettings(true);
        const warnings = [];
        const hider = new GnomeMediaHider({
            settings,
            getSection: () => broken,
            warn: m => warnings.push(m),
        });
        check(settings.get_boolean('hide-gnome-media') === false,
            `${label}: auto-disables setting back to false`);
        check(warnings.length === 1, `${label}: logs one warning (${warnings.length})`);
        if (broken && typeof broken === 'object' && !hadOwn)
            check(!Object.hasOwn(broken, '_shouldShow'), `${label}: leaves no own override behind`);
        hider.destroy();
    }
}

finish('gnomeMedia');
