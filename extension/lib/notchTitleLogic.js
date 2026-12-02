// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

// Pure: no GObject imports, runs under plain gjs.

const BRACKET_PAIRS = Object.freeze([
    ['(', ')'],
    ['[', ']'],
    ['【', '】'],
    ['（', '）'],
    ['「', '」'],
    ['『', '』'],
]);

const OPEN_TO_CLOSE = new Map(BRACKET_PAIRS);
const CLOSE_TO_OPEN = new Map(BRACKET_PAIRS.map(([o, c]) => [c, o]));
const TRAILING_SEPARATOR_RE = /[\s\-–—|/:,;]+$/;

/**
 * Strips one rightmost balanced trailing bracketed group when non-empty text
 * precedes it. Returns `null` if the string does not end cleanly with a
 * balanced trailing bracket group or if nothing remains before it.
 */
export function stripOneTrailingBracketed(text) {
    if (typeof text !== 'string')
        return null;
    const trimmed = text.trimEnd();
    if (!trimmed)
        return null;
    const closeChar = trimmed[trimmed.length - 1];
    const matchOpen = CLOSE_TO_OPEN.get(closeChar);
    if (!matchOpen)
        return null;

    const stack = [matchOpen];
    for (let i = trimmed.length - 2; i >= 0; i--) {
        const ch = trimmed[i];
        const expectedOpen = CLOSE_TO_OPEN.get(ch);
        if (expectedOpen) {
            stack.push(expectedOpen);
            continue;
        }
        if (OPEN_TO_CLOSE.has(ch)) {
            if (stack[stack.length - 1] !== ch)
                return null;
            stack.pop();
            if (stack.length === 0) {
                const prefix = trimmed.slice(0, i).trimEnd();
                return prefix.length > 0 ? prefix : null;
            }
        }
    }
    return null;
}

/**
 * Drops any unmatched trailing opening bracket and everything after it (only
 * when non-empty text precedes it), then strips trailing dangling separators.
 */
export function cleanDanglingTail(text) {
    if (typeof text !== 'string')
        return '';
    let out = text.trimEnd();
    if (!out)
        return '';

    const stack = [];
    for (let i = 0; i < out.length; i++) {
        const ch = out[i];
        if (OPEN_TO_CLOSE.has(ch)) {
            stack.push({open: ch, idx: i});
            continue;
        }
        const expectedOpen = CLOSE_TO_OPEN.get(ch);
        if (expectedOpen && stack.length > 0 && stack[stack.length - 1].open === expectedOpen)
            stack.pop();
    }
    if (stack.length > 0) {
        const beforeUnclosed = out.slice(0, stack[0].idx).trimEnd();
        if (beforeUnclosed.length > 0)
            out = beforeUnclosed;
    }

    const noSep = out.replace(TRAILING_SEPARATOR_RE, '');
    return noSep.length > 0 ? noSep : out.trimEnd();
}

/**
 * Removes all balanced trailing bracketed groups and dangling tails while
 * keeping non-empty bracket-only titles intact.
 */
export function stripTrailingBracketed(text) {
    let cur = cleanDanglingTail(String(text ?? '').trim());
    while (true) {
        const next = stripOneTrailingBracketed(cur);
        if (next === null)
            break;
        cur = cleanDanglingTail(next);
    }
    return cur;
}

/**
 * Shapes a track title for the notch without splitting words or leaving broken
 * brackets or mixed-script fragments.
 */
export function fitNotchTitle(title, maxWidth, measureWidth) {
    const raw = String(title ?? '').replace(/\s+/g, ' ').trim();
    if (!raw || !(maxWidth > 0) || typeof measureWidth !== 'function')
        return raw;
    if (measureWidth(raw) <= maxWidth)
        return raw;

    let cur = raw;
    while (true) {
        const stripped = stripOneTrailingBracketed(cur);
        if (stripped === null)
            break;
        const cleaned = cleanDanglingTail(stripped);
        if (!cleaned || cleaned === cur)
            break;
        if (measureWidth(cleaned) <= maxWidth)
            return cleaned;
        cur = cleaned;
    }

    const noUnclosed = cleanDanglingTail(cur);
    if (noUnclosed && noUnclosed !== cur) {
        if (measureWidth(noUnclosed) <= maxWidth)
            return noUnclosed;
        cur = noUnclosed;
    }

    const words = cur.split(' ').filter(Boolean);
    if (words.length <= 1)
        return cur;

    for (let k = words.length - 1; k >= 1; k--) {
        const candidate = cleanDanglingTail(words.slice(0, k).join(' '));
        if (!candidate)
            continue;
        const withEllipsis = `${candidate}…`;
        if (measureWidth(withEllipsis) <= maxWidth)
            return withEllipsis;
    }

    return cleanDanglingTail(words[0]) || words[0];
}
