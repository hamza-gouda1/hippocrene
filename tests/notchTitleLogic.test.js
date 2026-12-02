// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, assert as ok, eq, run, loadLib} from './support/kit.js';

const {
    stripOneTrailingBracketed,
    stripTrailingBracketed,
    cleanDanglingTail,
    fitNotchTitle,
} = await loadLib('notchTitleLogic.js');

const fixedMeasure = s => s.length * 10;

test('stripOneTrailingBracketed removes one outermost trailing bracket group when non-empty prefix remains', () => {
    eq(stripOneTrailingBracketed("La Vie D'artiste [حكاية طويلة جداً]"), "La Vie D'artiste");
    eq(stripOneTrailingBracketed('Song (Remastered 2024)'), 'Song');
    eq(stripOneTrailingBracketed('Song 【Official Video】'), 'Song');
    eq(stripOneTrailingBracketed('Song （Live）'), 'Song');
    eq(stripOneTrailingBracketed('Song (Live [Tokyo 2024])'), 'Song');
    eq(stripOneTrailingBracketed('Song (Live) [Remaster]'), 'Song (Live)');
    eq(stripOneTrailingBracketed('La Vie D\'artiste - [حكاية]'), "La Vie D'artiste -");
    eq(stripOneTrailingBracketed('(Intro)'), null);
    eq(stripOneTrailingBracketed('[Bonus]'), null);
    eq(stripOneTrailingBracketed('Plain Title'), null);
});

test('cleanDanglingTail drops unmatched trailing opening brackets and dangling separators', () => {
    eq(cleanDanglingTail("La Vie D'artiste [حكاية"), "La Vie D'artiste");
    eq(cleanDanglingTail("La Vie D'artiste -"), "La Vie D'artiste");
    eq(cleanDanglingTail('Midnight Walk (Extended'), 'Midnight Walk');
    eq(cleanDanglingTail('[Solo'), '[Solo');
    eq(cleanDanglingTail('Glass Harbour'), 'Glass Harbour');
});

test('stripTrailingBracketed removes chained trailing bracket groups', () => {
    eq(stripTrailingBracketed('Song (Live) [Remaster]'), 'Song');
    eq(stripTrailingBracketed('La Vie D\'artiste - [حكاية طويلة]'), "La Vie D'artiste");
    eq(stripTrailingBracketed('(Intro)'), '(Intro)');
});

test('fitNotchTitle keeps short Latin titles unchanged', () => {
    eq(fitNotchTitle('Glass Harbour', 200, fixedMeasure), 'Glass Harbour');
    eq(fitNotchTitle('', 150, fixedMeasure), '');
});

test('fitNotchTitle drops trailing bracketed suffixes before shortening at word boundaries', () => {
    const mixed = "La Vie D'artiste [حكاية طويلة جداً]";
    eq(fitNotchTitle(mixed, 180, fixedMeasure), "La Vie D'artiste");
    ok(!fitNotchTitle(mixed, 180, fixedMeasure).includes('['), 'no unmatched opening bracket');
    ok(!/[\u0600-\u06FF]/.test(fitNotchTitle(mixed, 180, fixedMeasure)), 'no stray Arabic letter');

    const arabic = 'ضوء آخر الليل في شارع البحر (نسخة حفلة مباشرة)';
    eq(fitNotchTitle(arabic, 320, fixedMeasure), 'ضوء آخر الليل في شارع البحر');
    const shortArabic = fitNotchTitle(arabic, 200, fixedMeasure);
    ok(shortArabic.endsWith('…'), 'Arabic overflow ends with ellipsis');
    ok(!shortArabic.includes('('), 'Arabic overflow omits bracketed group');
    ok(arabic.startsWith(shortArabic.slice(0, -1)), 'word-boundary prefix of Arabic title');
    ok(arabic[shortArabic.length - 1] === ' ', 'cuts strictly on whitespace boundary');

    // Multiple trailing groups: keep inner group if removing outer makes it fit.
    eq(fitNotchTitle('Song (Live) [Remaster]', 120, fixedMeasure), 'Song (Live)');
    eq(fitNotchTitle('Song (Live) [Remaster]', 60, fixedMeasure), 'Song');

    // Dangling separator before bracket.
    eq(fitNotchTitle("La Vie D'artiste - [حكاية طويلة]", 180, fixedMeasure), "La Vie D'artiste");
});

test('fitNotchTitle handles nested, unmatched, mid-title brackets, bracket-only, and single giant words', () => {
    eq(fitNotchTitle('Song (Live [Tokyo 2024])', 80, fixedMeasure), 'Song');
    eq(fitNotchTitle("La Vie D'artiste [حكاية", 180, fixedMeasure), "La Vie D'artiste");
    eq(fitNotchTitle('Midnight Walk (Extended Club Mix) Finale', 180, fixedMeasure), 'Midnight Walk…');

    const longLatin = 'The Longest Midnight Journey Across Every Northern Harbour';
    const fitted = fitNotchTitle(longLatin, 290, fixedMeasure);
    eq(fitted, 'The Longest Midnight Journey…');
    ok(longLatin[fitted.length - 1] === ' ', 'shortened strictly at word boundary');

    // Bracket-only title stays non-empty.
    eq(fitNotchTitle('(Intro)', 150, fixedMeasure), '(Intro)');
    eq(fitNotchTitle('[Bonus]', 50, fixedMeasure), '[Bonus]');

    // Single very long word is never split by character in JS.
    const word = 'SupercalifragilisticexpialidociousAntidisestablishmentarianism';
    eq(fitNotchTitle(word, 140, fixedMeasure), word);
});

await run('notchTitleLogic');
