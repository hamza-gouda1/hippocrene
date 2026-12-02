// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// Proves the isolated GNOME Shell QA session disables extension update checks,
// automatic location/weather lookups, and direct external HTTP(S) routing while
// keeping loopback mock servers reachable on 127.0.0.1.

import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UUID = 'hippocrene@hamza-gouda';
const ENABLED = 1;

export default async function ({wait}) {
    const result = {failed: []};
    const expect = (ok, what) => {
        if (!ok)
            result.failed.push(what);
    };
    const extension = () => Main.extensionManager.lookup(UUID);

    try {
        Main.extensionManager.enableExtension(UUID);
        await wait(2500);
        expect(extension()?.state === ENABLED, `enabled (${extension()?.error ?? 'no error'})`);

        expect(Main.extensionManager.updatesSupported === false,
            `extension updates disabled in isolated Shell (updatesSupported=${Main.extensionManager.updatesSupported})`);

        const location = new Gio.Settings({schema_id: 'org.gnome.system.location'});
        expect(location.get_boolean('enabled') === false,
            `location service disabled (enabled=${location.get_boolean('enabled')})`);

        const weather = new Gio.Settings({schema_id: 'org.gnome.shell.weather'});
        expect(weather.get_boolean('automatic-location') === false,
            `weather automatic location disabled (automatic-location=${weather.get_boolean('automatic-location')})`);

        const resolver = Gio.ProxyResolver.get_default();
        const extProxies = resolver.lookup('https://extensions.gnome.org/update-info/', null);
        const localProxies = resolver.lookup('http://127.0.0.1:12345/', null);
        expect(Array.isArray(extProxies) && !extProxies.includes('direct://'),
            `external HTTPS requests do not route direct (${JSON.stringify(extProxies)})`);
        expect(Array.isArray(localProxies) && localProxies.includes('direct://'),
            `loopback mock servers still route direct (${JSON.stringify(localProxies)})`);

        return result;
    } finally {
        if (extension()?.state === ENABLED)
            Main.extensionManager.disableExtension(UUID);
    }
}
