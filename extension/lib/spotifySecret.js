// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Secret from 'gi://Secret?version=1';

import {parseTokenBundle, serializeTokenBundle} from './spotifyLogic.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.hippocrene.spotify';
const LABEL = 'Hippocrene Spotify Session';
const ATTRIBUTES = Object.freeze({
    service: SCHEMA_ID,
    account: 'default',
});

let _schema = null;
function getSchema() {
    if (!_schema) {
        _schema = Secret.Schema.new(
            SCHEMA_ID,
            Secret.SchemaFlags.NONE,
            {
                service: Secret.SchemaAttributeType.STRING,
                account: Secret.SchemaAttributeType.STRING,
            }
        );
    }
    return _schema;
}

function defaultStore(secretValue, cancellable) {
    return new Promise((resolve, reject) => {
        Secret.password_store(
            getSchema(),
            ATTRIBUTES,
            Secret.COLLECTION_DEFAULT,
            LABEL,
            secretValue,
            cancellable,
            (_source, res) => {
                try {
                    resolve(Secret.password_store_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function defaultLookup(cancellable) {
    return new Promise((resolve, reject) => {
        Secret.password_lookup(
            getSchema(),
            ATTRIBUTES,
            cancellable,
            (_source, res) => {
                try {
                    resolve(Secret.password_lookup_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function defaultClear(cancellable) {
    return new Promise((resolve, reject) => {
        Secret.password_clear(
            getSchema(),
            ATTRIBUTES,
            cancellable,
            (_source, res) => {
                try {
                    resolve(Secret.password_clear_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function classifyError(err) {
    if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
        return {code: 'cancelled', message: 'Keyring operation cancelled.'};
    const msg = String(err?.message ?? err ?? '').toLowerCase();
    if (msg.includes('locked') || msg.includes('prompt'))
        return {code: 'keyring-locked', message: 'Keyring is locked. Unlock your keyring to use Spotify features.'};
    return {
        code: 'keyring-unavailable',
        message: 'Secret Service keyring is unavailable. Tokens are never stored in files.',
    };
}

/**
 * Stores Spotify OAuth tokens asynchronously in Secret Service (libsecret).
 * Never writes tokens to disk, environment variables, or settings.
 */
export class SpotifySecretStore {
    constructor({store, lookup, clear} = {}) {
        this._store = store ?? defaultStore;
        this._lookup = lookup ?? defaultLookup;
        this._clear = clear ?? defaultClear;
    }

    async save(bundle, cancellable = null) {
        let serialized;
        try {
            serialized = serializeTokenBundle(bundle);
        } catch (_e) {
            return {ok: false, code: 'invalid-bundle', message: 'Cannot store invalid Spotify token bundle.'};
        }
        try {
            const ok = await this._store(serialized, cancellable);
            if (!ok)
                return {ok: false, code: 'keyring-unavailable', message: 'Could not save Spotify session to keyring.'};
            return {ok: true};
        } catch (e) {
            return {ok: false, ...classifyError(e)};
        }
    }

    async load(cancellable = null) {
        try {
            const raw = await this._lookup(cancellable);
            if (!raw)
                return {ok: true, bundle: null};
            const bundle = parseTokenBundle(raw);
            return {ok: true, bundle};
        } catch (e) {
            return {ok: false, bundle: null, ...classifyError(e)};
        }
    }

    async clear(cancellable = null) {
        try {
            await this._clear(cancellable);
            return {ok: true};
        } catch (e) {
            return {ok: false, ...classifyError(e)};
        }
    }
}

void GLib;
