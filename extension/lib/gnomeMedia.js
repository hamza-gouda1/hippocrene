// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

/** Checks whether `section` exposes the GNOME 46 MediaSection contract we expect. */
export function isSupportedSection(section) {
    return section !== null &&
        typeof section === 'object' &&
        typeof section._sync === 'function' &&
        typeof section._shouldShow === 'function' &&
        typeof section.visible === 'boolean';
}

/**
 * Optionally hides GNOME Shell's built-in notification-list MediaSection while
 * Hippocrene is enabled and `hide-gnome-media` is true. Never mutates any
 * shared prototype and restores the instance completely on toggle-off/destroy.
 */
export class GnomeMediaHider {
    /**
     * @param {object} options
     * @param {object} options.settings GSettings-compatible object
     * @param {Function} options.getSection returns `dateMenu._messageList._mediaSection` or null
     * @param {Function} [options.warn] warning logger
     */
    constructor({settings, getSection, warn = msg => console.warn(msg)} = {}) {
        this._settings = settings;
        this._getSection = getSection;
        this._warn = warn;
        this._section = null;
        this._origDescriptor = null;
        this._hadOwnShouldShow = false;
        this._active = false;
        this._destroyed = false;
        this._sigId = this._settings.connect('changed::hide-gnome-media', () => this._sync());
        this._sync();
    }

    _sync() {
        if (this._destroyed)
            return;
        if (!this._settings.get_boolean('hide-gnome-media')) {
            this._restore();
            return;
        }
        const section = this._getSection?.() ?? null;
        if (this._active) {
            if (section === this._section) {
                try {
                    section._sync();
                } catch (_e) {
                    this._restore();
                    this._disableSafely('Hippocrene: GNOME media section sync failed; disabling hide-gnome-media.');
                }
                return;
            }
            this._restore();
        }
        if (!isSupportedSection(section)) {
            this._disableSafely('Hippocrene: GNOME media section internals differ; disabling hide-gnome-media.');
            return;
        }
        const origDesc = Object.getOwnPropertyDescriptor(section, '_shouldShow') ?? null;
        try {
            Object.defineProperty(section, '_shouldShow', {
                value: () => false,
                configurable: true,
                writable: true,
                enumerable: false,
            });
        } catch (_e) {
            this._disableSafely('Hippocrene: cannot configure GNOME media section; disabling hide-gnome-media.');
            return;
        }
        this._section = section;
        this._origDescriptor = origDesc;
        this._hadOwnShouldShow = origDesc !== null;
        this._active = true;
        try {
            section._sync();
        } catch (_e) {
            this._restore();
            this._disableSafely('Hippocrene: GNOME media section sync failed; disabling hide-gnome-media.');
            return;
        }
        if (section.visible !== false) {
            this._restore();
            this._disableSafely('Hippocrene: GNOME media section did not hide; disabling hide-gnome-media.');
        }
    }

    _disableSafely(msg) {
        this._warn?.(msg);
        if (this._settings?.get_boolean('hide-gnome-media'))
            this._settings.set_boolean('hide-gnome-media', false);
    }

    _restore() {
        const section = this._section;
        const hadOwn = this._hadOwnShouldShow;
        const origDesc = this._origDescriptor;
        const active = this._active;
        this._section = null;
        this._origDescriptor = null;
        this._hadOwnShouldShow = false;
        this._active = false;
        if (!active || !section)
            return;
        try {
            if (hadOwn && origDesc)
                Object.defineProperty(section, '_shouldShow', origDesc);
            else
                delete section._shouldShow;
            section._sync();
        } catch (_e) {
            // The Shell panel section may already be disposing during shutdown.
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._sigId && this._settings) {
            this._settings.disconnect(this._sigId);
            this._sigId = 0;
        }
        this._restore();
        this._settings = null;
        this._getSection = null;
        this._warn = null;
    }
}
