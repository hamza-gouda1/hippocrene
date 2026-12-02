// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {test, eq, assert, run, loadLib} from './support/kit.js';

const {canActivateApp, desktopCandidates, resolveApp} = await loadLib('appLaunchLogic.js');

test('normalizes desktopEntry with or without .desktop suffix and generates Snap/browser variants', () => {
    const spot = desktopCandidates({desktopEntry: 'com.spotify.Client.desktop'});
    eq(spot.desktopIds[0], 'com.spotify.Client.desktop');
    assert(!spot.desktopIds.some(id => id.endsWith('.desktop.desktop')), 'no double .desktop');

    const chrome = desktopCandidates({
        busName: 'org.mpris.MediaPlayer2.chromium.instance1234',
        identity: 'Chromium',
    });
    assert(chrome.desktopIds.includes('chromium.desktop'));
    assert(chrome.desktopIds.includes('chromium-browser.desktop'));
    assert(chrome.desktopIds.includes('chromium_chromium.desktop'));
    assert(chrome.wmClasses.includes('Chromium'));

    const ff = desktopCandidates({desktopEntry: 'firefox'});
    assert(ff.desktopIds.includes('firefox.desktop'));
    assert(ff.desktopIds.includes('firefox_firefox.desktop'));
    assert(ff.desktopIds.includes('org.mozilla.firefox.desktop'));
});

test('resolves exact, Snap, Flatpak, heuristic basename, and startup wmclass', () => {
    const flatpak = {id: 'com.spotify.Client.desktop'};
    const snap = {id: 'spotify_spotify.desktop'};
    const browser = {id: 'google-chrome.desktop'};
    const heuristicApp = {id: 'org.gnome.Lollypop.desktop'};

    const sysExact = {
        lookup_app: id => (id === 'com.spotify.Client.desktop' ? flatpak : null),
    };
    eq(resolveApp(sysExact, {desktopEntry: 'com.spotify.Client.desktop'}), flatpak);
    eq(resolveApp(sysExact, {desktopEntry: 'com.spotify.Client'}), flatpak);

    const sysSnap = {
        lookup_app: id => (id === 'spotify_spotify.desktop' ? snap : null),
    };
    eq(resolveApp(sysSnap, {desktopEntry: 'spotify'}), snap);

    const sysStream = {
        lookup_app: id => (id === 'google-chrome-stable.desktop' ? null
            : id === 'google-chrome.desktop' ? browser : null),
    };
    eq(resolveApp(sysStream, {appId: 'google-chrome-stable'}), browser);

    const sysHeuristic = {
        lookup_app: () => null,
        lookup_heuristic_basename: id => (id === 'lollypop.desktop' ? heuristicApp : null),
    };
    eq(resolveApp(sysHeuristic, {desktopEntry: 'lollypop'}), heuristicApp);

    const wmApp = {id: 'vlc.desktop'};
    const sysWm = {
        lookup_app: () => null,
        lookup_heuristic_basename: () => null,
        lookup_startup_wmclass: wm => (wm === 'VLC media player' ? wmApp : null),
    };
    eq(resolveApp(sysWm, {identity: 'VLC media player'}), wmApp);
    eq(resolveApp(sysWm, {identity: 'Unknown App'}), null);
    eq(resolveApp(null, {desktopEntry: 'spotify'}), null);
});

test('canActivateApp requires either a resolved app or MPRIS CanRaise', () => {
    eq(canActivateApp({id: 'x.desktop'}, false), true);
    eq(canActivateApp(null, true), true);
    eq(canActivateApp(null, false), false);
});

await run('appLaunchLogic');
