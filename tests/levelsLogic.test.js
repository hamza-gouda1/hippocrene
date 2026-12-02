// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {FrameReader, retryDelay} from '../extension/lib/levelsLogic.js';
import {check, equal, finish} from './support/check.js';

const f = (a, b, c) => [a / 255, b / 255, c / 255];

{
    const r = new FrameReader();
    equal(r.push(new Uint8Array([255, 0, 51])), f(255, 0, 51), 'whole frame');
    equal(r.push(new Uint8Array([])), null, 'empty');
    equal(r.push(null), null, 'null');
    equal(r.push(undefined), null, 'undefined');
}

// Every split point of a three-frame stream, in two and in three pieces.
{
    const data = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    for (let i = 0; i <= data.length; i++) {
        for (let j = i; j <= data.length; j++) {
            const r = new FrameReader();
            let last = null;
            for (const piece of [data.slice(0, i), data.slice(i, j), data.slice(j)]) {
                const frame = r.push(Uint8Array.from(piece));
                if (frame)
                    last = frame;
            }
            equal(last, f(7, 8, 9), `split ${i},${j}`);
            check(r._count === 0, `no leftover after split ${i},${j}`);
        }
    }
}

// One byte at a time keeps frames aligned and leftovers at most two.
{
    const r = new FrameReader();
    const got = [];
    for (let i = 1; i <= 12; i++) {
        const frame = r.push(Uint8Array.of(i));
        check(r._count <= 2, 'leftover bounded');
        if (frame)
            got.push(Math.round(frame[0] * 255));
    }
    equal(got, [1, 4, 7, 10], 'byte by byte');
}

// Multi-frame chunk with a remainder: newest complete frame wins, tail kept.
{
    const r = new FrameReader();
    equal(r.push(Uint8Array.from([10, 11, 12, 20, 21, 22, 30, 31])), f(20, 21, 22), 'newest of many');
    check(r._count === 2, 'two bytes kept');
    equal(r.push(Uint8Array.of(32)), f(30, 31, 32), 'leftover completes');
    equal(r.push(Uint8Array.of(1, 2)), null, 'partial only');
    equal(r.push(Uint8Array.of(3, 4)), f(1, 2, 3), 'leftover then one byte');
    equal(r.push(Uint8Array.of(5, 6)), f(4, 5, 6), 'continues aligned');
    equal(r.push(Uint8Array.of(7, 8)), null, 'buffers partial before empty push');
    equal(r.push(new Uint8Array([])), null, 'empty push keeps buffered bytes');
    equal(r.push(null), null, 'null push keeps buffered bytes');
    equal(r.push(Uint8Array.of(9)), f(7, 8, 9), 'buffered bytes complete frame');
    r.push(Uint8Array.of(10, 11));
    r.reset();
    check(r._count === 0, 'reset clears leftover');
    equal(r.push(Uint8Array.of(12, 13, 14)), f(12, 13, 14), 'fresh frame after reset');
}

{
    const r = new FrameReader();
    const big = new Uint8Array(100000);
    for (let i = 0; i < big.length; i++)
        big[i] = i % 251;
    const frame = r.push(big);
    const end = 100000 - (100000 % 3);
    equal(frame, f(big[end - 3], big[end - 2], big[end - 1]), 'huge chunk');
    check(r._count === 100000 % 3, 'huge chunk leftover');
}

equal(retryDelay(1), 1000, 'retry 1');
equal(retryDelay(2), 2000, 'retry 2');
equal(retryDelay(3), 4000, 'retry 3');
equal(retryDelay(4), null, 'give up');
equal(retryDelay(0), null, 'zero');
equal(retryDelay(-1), null, 'negative');
equal(retryDelay(1.5), null, 'float');
equal(retryDelay(Infinity), null, 'Infinity');
equal(retryDelay(null), null, 'null');
equal(retryDelay(NaN), null, 'NaN');

finish('levelsLogic');
