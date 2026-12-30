// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, run, loadLib} from './support/kit.js';

const {formatOutputLabel, outputIconCandidates, outputIconKind} = await loadLib('mixerLogic.js');

test('formatOutputLabel builds compact chip labels and disambiguated picker labels', () => {
    eq(formatOutputLabel({description: 'soundcore P40i', origin: ''}), {
        chipLabel: 'soundcore P40i',
        listLabel: 'soundcore P40i',
    });
    eq(formatOutputLabel({description: 'Speakers', origin: 'Built-in Audio'}), {
        chipLabel: 'Speakers',
        listLabel: 'Speakers – Built-in Audio',
    });
    eq(formatOutputLabel({description: 'Handsfree', origin: 'soundcore P40i'}), {
        chipLabel: 'soundcore P40i',
        listLabel: 'Handsfree – soundcore P40i',
    });
    eq(formatOutputLabel({description: 'Headphones', origin: 'Built-in Audio'}), {
        chipLabel: 'Headphones',
        listLabel: 'Headphones – Built-in Audio',
    });
    eq(formatOutputLabel({description: 'soundcore P40i Handsfree', origin: 'soundcore P40i'}), {
        chipLabel: 'soundcore P40i Handsfree',
        listLabel: 'soundcore P40i Handsfree',
    });
    eq(formatOutputLabel({description: 'HDMI', origin: 'HDMI'}), {
        chipLabel: 'HDMI',
        listLabel: 'HDMI',
    });
    eq(formatOutputLabel({}), {chipLabel: '', listLabel: ''});
});

test('outputIconCandidates orders symbolic icons with speaker fallback', () => {
    const bt = outputIconCandidates({
        iconName: 'audio-headset-bluetooth',
        formFactor: 'headset',
        portName: 'headset-output',
    });
    eq(bt, [
        'audio-headset-bluetooth-symbolic',
        'audio-headset-bluetooth',
        'audio-headset-symbolic',
        'audio-speakers-symbolic',
    ]);

    const hp = outputIconCandidates({formFactor: 'headphone'});
    eq(hp, ['audio-headphones-symbolic', 'audio-speakers-symbolic']);

    const hdmi = outputIconCandidates({portName: 'hdmi-output-0'});
    eq(hdmi, ['video-display-symbolic', 'audio-card-symbolic', 'audio-speakers-symbolic']);

    eq(outputIconCandidates({}), ['audio-speakers-symbolic']);
});

test('outputIconKind maps device metadata to hairline icon kinds', () => {
    eq(outputIconKind({iconName: 'audio-headset-bluetooth', formFactor: 'headset'}), 'headset');
    eq(outputIconKind({iconName: 'audio-card', portName: 'handsfree-output'}), 'headset');
    eq(outputIconKind({iconName: 'audio-headphones-symbolic'}), 'headphones');
    eq(outputIconKind({formFactor: 'headphone'}), 'headphones');
    eq(outputIconKind({portName: 'hdmi-output-0'}), 'display');
    eq(outputIconKind({iconName: 'video-display'}), 'display');
    eq(outputIconKind({formFactor: 'tv'}), 'display');
    eq(outputIconKind({iconName: 'audio-speakers', formFactor: 'internal'}), 'speaker');
    eq(outputIconKind({}), 'speaker');
    eq(outputIconKind(), 'speaker');
});

await run('mixerLogic');
