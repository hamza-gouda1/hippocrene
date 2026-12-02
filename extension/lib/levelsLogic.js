// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

export const FRAME_SIZE = 3;
export const RETRY_DELAYS_MS = [1000, 2000, 4000];
export const GOOD_RUN_MS = 60000;

/**
 * Joins partial pipe reads into 3-byte frames. Only the newest complete frame
 * matters, because older ones are already stale.
 */
export class FrameReader {
    constructor() {
        this._left = new Uint8Array(FRAME_SIZE - 1);
        this._count = 0;
        this._out = [0, 0, 0];
    }

    push(bytes) {
        if (!bytes || !(bytes.length > 0))
            return null;
        const left = this._count;
        const total = left + bytes.length;
        const rest = total % FRAME_SIZE;
        const end = total - rest;

        let frame = null;
        if (end >= FRAME_SIZE) {
            const start = end - FRAME_SIZE;
            for (let i = 0; i < FRAME_SIZE; i++) {
                const at = start + i;
                const b = at < left ? this._left[at] : bytes[at - left];
                this._out[i] = Math.min(255, Math.max(0, b | 0)) / 255;
            }
            frame = this._out.slice();
        }

        const kept = new Uint8Array(FRAME_SIZE - 1);
        for (let i = 0; i < rest; i++) {
            const at = end + i;
            kept[i] = at < left ? this._left[at] : bytes[at - left];
        }
        this._left = kept;
        this._count = rest;
        return frame;
    }

    reset() {
        this._count = 0;
    }
}

/** Delay before retry number `failures` (1-based), or null to give up. */
export function retryDelay(failures) {
    if (!Number.isInteger(failures) || failures < 1 || failures > RETRY_DELAYS_MS.length)
        return null;
    return RETRY_DELAYS_MS[failures - 1];
}
