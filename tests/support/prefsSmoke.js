// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';

const EXT_DIR = GLib.getenv('HP_PREFS_EXT_DIR');
const EXPECT_HELPER = GLib.getenv('HP_PREFS_EXPECT_HELPER') === '1';

function check(cond, msg) {
    if (!cond)
        throw new Error(`prefsSmoke assertion failed: ${msg}`);
}

const gresource = Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource');
gresource._register();

const {extensionManager} = await import('resource:///org/gnome/Shell/Extensions/js/extensionsService.js');
const prefsModule = await import(`${GLib.filename_to_uri(EXT_DIR, null)}/prefs.js`);
const PrefsClass = prefsModule.default;

const metadata = JSON.parse(new TextDecoder().decode(
    GLib.file_get_contents(`${EXT_DIR}/metadata.json`)[1]));
metadata.dir = Gio.File.new_for_path(EXT_DIR);
metadata.path = EXT_DIR;

const serializedMeta = {};
for (const [k, v] of Object.entries(metadata)) {
    if (typeof v === 'string')
        serializedMeta[k] = GLib.Variant.new_string(v);
}
const extObj = extensionManager.createExtensionObject(new GLib.Variant('a{sv}', {
    uuid: GLib.Variant.new_string(metadata.uuid),
    path: GLib.Variant.new_string(EXT_DIR),
    ...serializedMeta,
}).deep_unpack());

const app = new Adw.Application({
    application_id: 'org.gnome.Hippocrene.PrefsSmoke',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});

let exitCode = 0;
let failure = null;

app.connect('activate', () => {
    const window = new Adw.PreferencesWindow({application: app});
    const prefs = new PrefsClass({...metadata});
    extObj.stateObj = prefs;
    prefs.fillPreferencesWindow(window);
    window.present();

    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
        try {
            const h = window._hippocrenePrefs;
            check(Boolean(h), 'window._hippocrenePrefs handle attached');
            const s = h.settings;

            // 1. Check all defaults
            check(s.get_string('motion') === 'full', `default motion is full (${s.get_string('motion')})`);
            check(s.get_int('title-width') === 148, `default title-width is 148 (${s.get_int('title-width')})`);
            check(s.get_strv('toggle-card').length === 0, 'default toggle-card is empty');
            check(s.get_boolean('live-levels') === false, 'default live-levels is false');
            check(s.get_boolean('hide-gnome-media') === false, 'default hide-gnome-media is false');
            check(s.get_string('spotify-client-id') === '', 'default spotify-client-id is empty');
            check(s.get_boolean('spotify-connected') === false, 'default spotify-connected is false');
            check(s.get_uint64('spotify-auth-rev') === 0, 'default spotify-auth-rev is 0');

            // 2. Check privacy & Spotify setup wording
            const spDesc = (h.spotifyGroup.description ?? '').toLowerCase();
            check(h.spotifyRedirectRow.subtitle === 'http://127.0.0.1:29173/callback' &&
                h.spotifyRedirectRow.subtitle_selectable && !spDesc.includes('localhost'),
            'Spotify setup shows the exact, copyable Redirect URI with its port');
            check(spDesc.length <= 200, `Spotify setup text stays short (${spDesc.length})`);
            check(spDesc.includes('keyring'), 'Spotify setup mentions keyring-only token storage');
            check(!h.spotifyLoginButton.sensitive && !h.spotifyLogoutButton.visible && !h.spotifyCancelButton.visible,
                'Spotify buttons stay inactive/hidden when logged out without client ID');

            h.spotifyClientIdRow.text = 'not-a-valid-id';
            check(!h.spotifyLoginButton.sensitive, 'invalid Spotify client ID keeps Log in disabled');
            h.spotifyClientIdRow.text = '0123456789abcdef0123456789abcdef';
            check(h.spotifyLoginButton.sensitive && s.get_string('spotify-client-id') === '0123456789abcdef0123456789abcdef',
                'valid Spotify client ID saves to settings and enables Log in');
            h.spotifyClientIdRow.text = '';
            check(!h.spotifyLoginButton.sensitive && s.get_string('spotify-client-id') === '',
                'clearing Spotify client ID disables Log in');
            const sub = (h.liveLevelsRow.subtitle ?? '').toLowerCase();
            check(sub.includes('microphone icon'), 'sound subtitle mentions GNOME microphone icon');
            check(sub.includes('speaker output') && sub.includes('never a microphone'),
                'sound subtitle states only speaker output is read');
            check(sub.includes('no audio is stored'), 'sound subtitle states no audio is stored');

            // 3. Check helper notice visibility
            check(h.helperNoticeRow.visible === !EXPECT_HELPER,
                `helperNoticeRow.visible (${h.helperNoticeRow.visible}) matches !EXPECT_HELPER (${!EXPECT_HELPER})`);

            // 4. Widget -> settings bindings
            h.motionRow.selected = 1;
            check(s.get_string('motion') === 'calm', 'motion combo writes calm');
            h.motionRow.selected = 0;
            check(s.get_string('motion') === 'full', 'motion combo restores full');

            h.widthRow.value = 212;
            check(s.get_int('title-width') === 212, `title-width spin writes 212 (${s.get_int('title-width')})`);

            h.hideMediaRow.active = true;
            check(s.get_boolean('hide-gnome-media') === true, 'hide-gnome-media switch turns on');
            h.hideMediaRow.active = false;
            check(s.get_boolean('hide-gnome-media') === false, 'hide-gnome-media switch turns off');

            h.liveLevelsRow.active = true;
            check(s.get_boolean('live-levels') === true, 'live-levels switch turns on');
            h.liveLevelsRow.active = false;
            check(s.get_boolean('live-levels') === false, 'live-levels switch turns off');

            check(s.get_boolean('lyrics-enabled') === false, 'lyrics are off by default');
            h.lyricsRow.active = true;
            check(s.get_boolean('lyrics-enabled') === true, 'lyrics-enabled switch turns on');
            h.lyricsRow.active = false;
            check(s.get_boolean('lyrics-enabled') === false, 'lyrics-enabled switch turns off');

            // 5. Shortcut conflict warning and Clear button
            check(!h.clearButton.sensitive && !h.conflictRow.visible,
                'clear button inactive and conflict row hidden when empty');
            s.set_strv('toggle-card', ['<Alt>F2']);
            check(h.clearButton.sensitive, 'clear button active when shortcut set');
            check(h.conflictRow.visible && h.conflictRow.subtitle.includes('Panel run dialog'),
                `conflict row shows conflict warning (${h.conflictRow.subtitle})`);
            h.clearButton.emit('clicked');
            check(s.get_strv('toggle-card').length === 0, 'clear button clears toggle-card');
            check(!h.clearButton.sensitive && !h.conflictRow.visible,
                'clear button disables and hides conflict row after clear');

            // 6. GTK4 focus-visible hygiene: structural containers & non-activatable rows
            check(window.has_css_class('hippocrene-prefs'),
                'preferences window has hippocrene-prefs scope class');
            let scrolledCount = 0;
            let listBoxCount = 0;
            const checkContainers = widget => {
                if (widget instanceof Gtk.ScrolledWindow) {
                    scrolledCount++;
                    check(!widget.focusable && widget.can_focus,
                        'ScrolledWindow is non-focusable while preserving can_focus');
                }
                if (widget instanceof Gtk.ListBox) {
                    listBoxCount++;
                    check(!widget.focusable && widget.can_focus,
                        'ListBox is non-focusable while preserving can_focus');
                }
                for (let c = widget.get_first_child?.(); c; c = c.get_next_sibling?.())
                    checkContainers(c);
            };
            checkContainers(h.page);
            check(scrolledCount >= 1 && listBoxCount >= 5,
                `found structural containers (scrolled=${scrolledCount}, listBox=${listBoxCount})`);
            for (const [name, row] of [
                ['conflictRow', h.conflictRow],
                ['helperNoticeRow', h.helperNoticeRow],
                ['spotifyRedirectRow', h.spotifyRedirectRow],
                ['spotifyStatusRow', h.spotifyStatusRow],
            ]) {
                check(!row.focusable && row.can_focus,
                    `non-activatable ${name} is non-focusable while keeping can_focus`);
            }
            for (const [name, ctrl] of [
                ['motionRow', h.motionRow],
                ['widthRow', h.widthRow],
                ['shortcutRow', h.shortcutRow],
                ['recordButton', h.recordButton],
                ['clearButton', h.clearButton],
                ['hideMediaRow', h.hideMediaRow],
                ['liveLevelsRow', h.liveLevelsRow],
                ['spotifyClientIdRow', h.spotifyClientIdRow],
                ['spotifyLoginButton', h.spotifyLoginButton],
                ['lyricsRow', h.lyricsRow],
            ]) {
                check(ctrl.focusable && ctrl.can_focus,
                    `interactive ${name} stays keyboard focusable`);
            }
            for (const [name, btn] of [
                ['recordButton', h.recordButton],
                ['clearButton', h.clearButton],
                ['spotifyLoginButton', h.spotifyLoginButton],
                ['spotifyCancelButton', h.spotifyCancelButton],
                ['spotifyLogoutButton', h.spotifyLogoutButton],
            ]) {
                check(!btn.focus_on_click, `${name} disables focus_on_click`);
            }
            const decoder = new TextDecoder();
            const prefsSrc = decoder.decode(GLib.file_get_contents(`${EXT_DIR}/prefs.js`)[1]);
            const cssSrc = decoder.decode(GLib.file_get_contents(`${EXT_DIR}/stylesheet.css`)[1]);
            check(prefsSrc.includes(':focus:focus-visible'),
                'prefs.js uses :focus:focus-visible leaf allowlist');
            for (const [label, src] of [['prefs.js', prefsSrc], ['stylesheet.css', cssSrc]]) {
                check(!/\*:focus-visible/.test(src), `${label} has no bare *:focus-visible`);
                check(!/(?<!:focus)\brow:focus-visible/.test(src),
                    `${label} has no bare row:focus-visible`);
            }

            // 7. Shortcut dialog opens modally and closes cleanly
            const dialog = h.openShortcutDialog();
            check(dialog instanceof Gtk.Window && dialog.visible, 'shortcut dialog opens visibly');
            check(dialog.has_css_class('hippocrene-prefs'),
                'shortcut dialog has hippocrene-prefs scope class');
            dialog.close();
            check(h.activeDialog === null, 'shortcut dialog clears activeDialog on close');

            // 8. Window teardown cleans handlers and handles
            window.close();
            check(window._hippocrenePrefs === null, 'window close cleans _hippocrenePrefs handle');
            check(!window.has_css_class('hippocrene-prefs'),
                'window close removes hippocrene-prefs class');
        } catch (e) {
            failure = e;
            exitCode = 1;
            window.close();
        }
        app.quit();
        return GLib.SOURCE_REMOVE;
    });
});

app.run([]);
if (failure) {
    printerr(failure.stack ?? failure.message ?? String(failure));
    System.exit(1);
}
print(`prefsSmoke: OK (expectHelper=${EXPECT_HELPER})`);
System.exit(exitCode);
