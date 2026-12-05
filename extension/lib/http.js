// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {isAllowedUrl} from './urlLogic.js';

const CHUNK_BYTES = 16384;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const _decoder = new TextDecoder();
const _encoder = new TextEncoder();

// Generic messages, keyed by error code. A value is a string or a function of
// the error details. `destroyed` is the one extra key: it shares the code
// `cancelled` with a cancelled request but has its own wording.
const DEFAULT_MESSAGES = Object.freeze({
    'cancelled': 'Request cancelled.',
    'destroyed': 'HTTP client destroyed.',
    'disallowed-origin': ({url}) => `Blocked request to disallowed origin: ${url}`,
    'bad-url': 'Invalid request URL.',
    'redirect-blocked': ({status}) => `Blocked HTTP redirect (${status}).`,
    'response-too-large': 'Response exceeded size limit.',
    'timeout': 'Request timed out.',
    'network-error': 'Network request failed.',
});

export function makeError(code, message, extra = {}) {
    const err = new Error(message);
    err.code = code;
    Object.assign(err, extra);
    return err;
}


function sendAsync(session, msg, cancellable) {
    return new Promise((resolve, reject) => {
        session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                resolve(s.send_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

export function readBytesAsync(stream, size, cancellable) {
    return new Promise((resolve, reject) => {
        stream.read_bytes_async(size, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            try {
                resolve(s.read_bytes_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/** Strict libsoup 3 client: origin allowlist, no redirects, bounded response & timeout. */
export function createHttpClient({
    allowedOrigins = [],
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    userAgent = 'Hippocrene',
    messages = {},
} = {}) {
    let session = new Soup.Session({max_conns: 4, max_conns_per_host: 2});
    session.set_user_agent(userAgent);

    const text = (key, details = {}) => {
        const m = messages[key] ?? DEFAULT_MESSAGES[key];
        return typeof m === 'function' ? m(details) : m;
    };

    return {
        async request({
            method = 'GET',
            url,
            headers = {},
            body = null,
            contentType = 'application/x-www-form-urlencoded',
            cancellable = null,
        } = {}) {
            if (!session)
                throw makeError('cancelled', text('destroyed'));
            if (!isAllowedUrl(url, allowedOrigins))
                throw makeError('disallowed-origin', text('disallowed-origin', {url}));
            if (cancellable?.is_cancelled())
                throw makeError('cancelled', text('cancelled'));

            const msg = Soup.Message.new(method, url);
            if (!msg)
                throw makeError('bad-url', text('bad-url', {url}));
            msg.add_flags(Soup.MessageFlags.NO_REDIRECT);
            for (const [k, v] of Object.entries(headers)) {
                if (v !== undefined && v !== null && v !== '')
                    msg.request_headers.append(k, String(v));
            }
            if (body !== null && body !== undefined)
                msg.set_request_body_from_bytes(contentType, new GLib.Bytes(_encoder.encode(String(body))));

            const innerCancel = new Gio.Cancellable();
            let timedOut = false;
            let oversized = false;
            const parentSig = cancellable
                ? cancellable.connect(() => innerCancel.cancel())
                : 0;
            let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timeoutId = 0;
                timedOut = true;
                innerCancel.cancel();
                return GLib.SOURCE_REMOVE;
            });

            let stream = null;
            try {
                stream = await sendAsync(session, msg, innerCancel);
                // Read guint status-code property directly because GJS rejects HTTP
                // status codes missing from Soup.Status (such as 429).
                const status = msg.status_code;
                if (status >= 300 && status < 400)
                    throw makeError('redirect-blocked', text('redirect-blocked', {status}), {status});

                const chunks = [];
                let total = 0;
                while (true) {
                    const bytes = await readBytesAsync(stream, CHUNK_BYTES, innerCancel);
                    const chunk = bytes.get_data();
                    if (!chunk || chunk.length === 0)
                        break;
                    total += chunk.length;
                    if (total > maxBytes) {
                        oversized = true;
                        innerCancel.cancel();
                        throw makeError('response-too-large', text('response-too-large'), {status});
                    }
                    chunks.push(chunk);
                }

                const merged = new Uint8Array(total);
                let offset = 0;
                for (const c of chunks) {
                    merged.set(c, offset);
                    offset += c.length;
                }
                const respHeaders = msg.get_response_headers();
                const retryAfter = respHeaders?.get_one('Retry-After') ?? '';
                return {
                    status,
                    headers: {retryAfter},
                    bodyText: _decoder.decode(merged),
                };
            } catch (e) {
                if (oversized)
                    throw makeError('response-too-large', text('response-too-large'));
                if (timedOut)
                    throw makeError('timeout', text('timeout'));
                if (cancellable?.is_cancelled())
                    throw makeError('cancelled', text('cancelled'));
                if (e.code)
                    throw e;
                throw makeError('network-error', e.message ?? text('network-error'));
            } finally {
                if (timeoutId) {
                    GLib.Source.remove(timeoutId);
                    timeoutId = 0;
                }
                if (parentSig && cancellable)
                    cancellable.disconnect(parentSig);
                if (stream) {
                    try {
                        stream.close_async(GLib.PRIORITY_DEFAULT, null, (s, r) => {
                            try {
                                s.close_finish(r);
                            } catch (_e) {
                                // Already closed.
                            }
                        });
                    } catch (_e) {
                        // Already closed.
                    }
                }
            }
        },

        destroy() {
            session?.abort();
            session = null;
        },
    };
}

