// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    TITLE_WIDTH_MAX, TITLE_WIDTH_MIN, clampTitleWidth, collectGnomeKeybindings,
    findShortcutConflicts, helperStatus, indexToMotion, isValidShortcut,
    motionToIndex,
} from './lib/prefsLogic.js';
import {REDIRECT_URI, isValidClientId} from './lib/spotifyLogic.js';

function _translateShortcutReason(reason) {
    switch (reason) {
    case 'Press a key together with Ctrl, Alt, or Super.':
        return _('Press a key together with Ctrl, Alt, or Super.');
    case 'Press a non-modifier key along with the modifier.':
        return _('Press a non-modifier key along with the modifier.');
    case 'Include Ctrl, Alt, or Super with that key.':
        return _('Include Ctrl, Alt, or Super with that key.');
    case 'Include Ctrl, Alt, or Super so regular typing keeps working.':
        return _('Include Ctrl, Alt, or Super so regular typing keeps working.');
    default:
        return reason;
    }
}

const PREFS_FOCUS_CSS = `
window.hippocrene-prefs,
window.hippocrene-prefs scrolledwindow,
window.hippocrene-prefs viewport,
window.hippocrene-prefs list,
window.hippocrene-prefs row:not(.activatable) {
    outline-style: none;
}

window.hippocrene-prefs button:focus:focus-visible,
window.hippocrene-prefs row.activatable:focus:focus-visible,
window.hippocrene-prefs switch:focus:focus-visible,
window.hippocrene-prefs checkbutton:focus:focus-visible,
window.hippocrene-prefs link:focus:focus-visible,
window.hippocrene-prefs menubutton > button:focus:focus-visible,
window.hippocrene-prefs dropdown > button:focus:focus-visible {
    outline-width: 2px;
    outline-style: solid;
    outline-offset: -2px;
}

window.hippocrene-prefs row.entry:focus-within,
window.hippocrene-prefs entry:focus-within,
window.hippocrene-prefs spinbutton:focus-within {
    outline-offset: -2px;
}
`;

function _defocusStructuralContainers(root) {
    for (let child = root?.get_first_child?.(); child; child = child.get_next_sibling?.()) {
        if (child instanceof Gtk.ScrolledWindow || child instanceof Gtk.ListBox) {
            child.set_focusable(false);
            child.set_can_focus(true);
        }
        _defocusStructuralContainers(child);
    }
}

function setAccessibleLabel(widget, label) {
    widget.update_property([Gtk.AccessibleProperty.LABEL], [label]);
}

function makeSettings(schemaSource, schemaId, path = null) {
    const schema = schemaSource.lookup(schemaId, true);
    if (!schema)
        throw new Error(`Missing schema: ${schemaId}`);
    return path
        ? new Gio.Settings({settings_schema: schema, path})
        : new Gio.Settings({settings_schema: schema});
}

export default class HippocrenePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(600, 620);
        window.search_enabled = true;
        window.add_css_class('hippocrene-prefs');

        const display = window.get_display();
        const cssProvider = new Gtk.CssProvider();
        if (typeof cssProvider.load_from_string === 'function')
            cssProvider.load_from_string(PREFS_FOCUS_CSS);
        else
            cssProvider.load_from_data(PREFS_FOCUS_CSS, -1);
        if (display) {
            Gtk.StyleContext.add_provider_for_display(
                display, cssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        }

        const settings = this.getSettings();
        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const gnomeBindings = collectGnomeKeybindings(
            defaultSource,
            (id, path) => makeSettings(defaultSource, id, path)
        );

        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });

        // ----------------------------------------------------------- Appearance
        const appearance = new Adw.PreferencesGroup({title: _('Appearance')});
        const motionModel = Gtk.StringList.new([_('Full'), _('Calm')]);
        const motionRow = new Adw.ComboRow({
            title: _('Motion'),
            subtitle: _('How strongly the liquid moves. System animations-off always wins.'),
            model: motionModel,
            selected: motionToIndex(settings.get_string('motion')),
        });
        let syncingMotion = false;
        let motionRowSig = motionRow.connect('notify::selected', () => {
            if (syncingMotion)
                return;
            syncingMotion = true;
            settings.set_string('motion', indexToMotion(motionRow.selected));
            syncingMotion = false;
        });
        let motionSettingSig = settings.connect('changed::motion', () => {
            if (syncingMotion)
                return;
            syncingMotion = true;
            motionRow.selected = motionToIndex(settings.get_string('motion'));
            syncingMotion = false;
        });
        appearance.add(motionRow);

        const adjustment = new Gtk.Adjustment({
            lower: TITLE_WIDTH_MIN,
            upper: TITLE_WIDTH_MAX,
            step_increment: 4,
            page_increment: 20,
            value: clampTitleWidth(settings.get_int('title-width')),
        });
        const widthRow = new Adw.SpinRow({
            title: _('Top bar title width'),
            subtitle: _('Maximum width in pixels for the title in the top bar.'),
            adjustment,
            digits: 0,
        });
        settings.bind('title-width', widthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        appearance.add(widthRow);
        page.add(appearance);

        // ------------------------------------------------------------- Controls
        const controls = new Adw.PreferencesGroup({title: _('Controls')});

        const shortcutRow = new Adw.ActionRow({
            title: _('Open or close the card'),
            subtitle: _('No shortcut is set by default.'),
        });
        const shortcutBox = new Gtk.Box({
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });
        const shortcutLabel = new Gtk.ShortcutLabel({
            disabled_text: _('Disabled'),
            valign: Gtk.Align.CENTER,
        });
        const recordButton = new Gtk.Button({
            label: _('Set…'),
            valign: Gtk.Align.CENTER,
            focus_on_click: false,
        });
        setAccessibleLabel(recordButton, _('Set keyboard shortcut'));
        const clearButton = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: _('Clear shortcut'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            focus_on_click: false,
        });
        setAccessibleLabel(clearButton, _('Clear keyboard shortcut'));
        shortcutBox.append(shortcutLabel);
        shortcutBox.append(recordButton);
        shortcutBox.append(clearButton);
        shortcutRow.add_suffix(shortcutBox);
        shortcutRow.activatable_widget = recordButton;
        controls.add(shortcutRow);

        const conflictRow = new Adw.ActionRow({
            title: _('Shortcut conflict'),
            visible: false,
            focusable: false,
            can_focus: true,
        });
        conflictRow.add_prefix(new Gtk.Image({
            icon_name: 'dialog-warning-symbolic',
            css_classes: ['warning'],
            valign: Gtk.Align.CENTER,
        }));
        controls.add(conflictRow);

        let activeDialog = null;
        const syncShortcut = () => {
            const list = settings.get_strv('toggle-card');
            const accel = list[0] ?? '';
            shortcutLabel.accelerator = accel;
            recordButton.label = accel ? _('Change…') : _('Set…');
            clearButton.sensitive = accel.length > 0;
            const matches = accel ? findShortcutConflicts(accel, gnomeBindings) : [];
            if (matches.length > 0) {
                conflictRow.subtitle = _('Already used by: %s').replace(
                    '%s', matches.map(m => m.label).join(', '));
                conflictRow.visible = true;
            } else {
                conflictRow.subtitle = '';
                conflictRow.visible = false;
            }
        };
        let shortcutSig = settings.connect('changed::toggle-card', syncShortcut);
        clearButton.connect('clicked', () => settings.set_strv('toggle-card', []));

        const openShortcutDialog = () => {
            if (activeDialog) {
                activeDialog.present();
                return activeDialog;
            }
            const dialog = new Gtk.Window({
                transient_for: window,
                modal: true,
                resizable: false,
                title: _('Set shortcut'),
                default_width: 380,
                css_classes: ['hippocrene-prefs'],
            });
            const body = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 12,
                margin_top: 24,
                margin_bottom: 24,
                margin_start: 24,
                margin_end: 24,
            });
            const promptLabel = new Gtk.Label({
                label: _('Press the new shortcut, Backspace to clear, or Escape to cancel.'),
                wrap: true,
                justify: Gtk.Justification.CENTER,
            });
            const hintLabel = new Gtk.Label({
                label: _('Include Ctrl, Alt, or Super.'),
                wrap: true,
                justify: Gtk.Justification.CENTER,
                css_classes: ['dim-label'],
            });
            const cancelButton = new Gtk.Button({
                label: _('Cancel'),
                halign: Gtk.Align.CENTER,
                focus_on_click: false,
            });
            cancelButton.connect('clicked', () => dialog.close());
            body.append(promptLabel);
            body.append(hintLabel);
            body.append(cancelButton);
            dialog.set_child(body);

            const keyCtrl = new Gtk.EventControllerKey();
            keyCtrl.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
                const mask = state & (
                    Gdk.ModifierType.CONTROL_MASK |
                    Gdk.ModifierType.SHIFT_MASK |
                    Gdk.ModifierType.ALT_MASK |
                    Gdk.ModifierType.SUPER_MASK
                );
                if (keyval === Gdk.KEY_Escape && mask === 0) {
                    dialog.close();
                    return Gdk.EVENT_STOP;
                }
                if ((keyval === Gdk.KEY_BackSpace || keyval === Gdk.KEY_Delete) &&
                    (mask & ~Gdk.ModifierType.SHIFT_MASK) === 0) {
                    settings.set_strv('toggle-card', []);
                    dialog.close();
                    return Gdk.EVENT_STOP;
                }
                const keyName = Gdk.keyval_name(keyval) ?? '';
                const checkRes = isValidShortcut(keyName, {
                    ctrl: Boolean(mask & Gdk.ModifierType.CONTROL_MASK),
                    alt: Boolean(mask & Gdk.ModifierType.ALT_MASK),
                    shift: Boolean(mask & Gdk.ModifierType.SHIFT_MASK),
                    superKey: Boolean(mask & Gdk.ModifierType.SUPER_MASK),
                });
                if (!checkRes.valid) {
                    hintLabel.label = _translateShortcutReason(checkRes.reason);
                    return Gdk.EVENT_STOP;
                }
                const lowerVal = Gdk.keyval_to_lower(keyval);
                if (!Gtk.accelerator_valid(lowerVal, mask)) {
                    hintLabel.label = _('That key combination cannot be used as a shortcut.');
                    return Gdk.EVENT_STOP;
                }
                const accel = Gtk.accelerator_name(lowerVal, mask);
                if (!accel) {
                    hintLabel.label = _('That key combination cannot be used as a shortcut.');
                    return Gdk.EVENT_STOP;
                }
                settings.set_strv('toggle-card', [accel]);
                dialog.close();
                return Gdk.EVENT_STOP;
            });
            dialog.add_controller(keyCtrl);
            dialog.connect('close-request', () => {
                activeDialog = null;
                return false;
            });
            activeDialog = dialog;
            dialog.present();
            return dialog;
        };
        recordButton.connect('clicked', openShortcutDialog);
        syncShortcut();

        const hideMediaRow = new Adw.SwitchRow({
            title: _("Hide GNOME's own media controls"),
            subtitle: _("Hides the built-in player in the notification list while Hippocrene is enabled. Restores it automatically when turned off or disabled."),
        });
        settings.bind('hide-gnome-media', hideMediaRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        controls.add(hideMediaRow);
        page.add(controls);

        // ---------------------------------------------------------------- Sound
        const sound = new Adw.PreferencesGroup({title: _('Sound')});
        const liveLevelsRow = new Adw.SwitchRow({
            title: _('React to sound'),
            subtitle: _('Moves the liquid with your speaker output. GNOME shows its microphone icon while this is on, although only speaker output is read—never a microphone—and no audio is stored.'),
        });
        settings.bind('live-levels', liveLevelsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        sound.add(liveLevelsRow);

        const helperPath = this.dir.get_child('bin').get_child('hippocrene-levels').get_path();
        const status = helperStatus(helperPath, {
            isRegular: p => GLib.file_test(p, GLib.FileTest.IS_REGULAR),
            isExecutable: p => GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE),
        });
        const helperNoticeRow = new Adw.ActionRow({
            title: status.reason === 'not-executable'
                ? _('Sound helper is not executable')
                : _('Sound helper not installed'),
            subtitle: _('Hippocrene works without it using gentle motion. Installing from source with install.sh adds it.'),
            visible: !status.installed,
            focusable: false,
            can_focus: true,
        });
        helperNoticeRow.add_prefix(new Gtk.Image({
            icon_name: 'dialog-information-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        sound.add(helperNoticeRow);
        page.add(sound);

        // -------------------------------------------------------------- Spotify
        const spotify = new Adw.PreferencesGroup({
            title: _('Spotify'),
            description: _('Optional Like button and Up next queue. Create a Spotify app (Development Mode needs Premium), add the Redirect URI below to it, and paste its Client ID. Tokens stay in your keyring.'),
        });

        const spotifyClientIdRow = new Adw.EntryRow({
            title: _('Client ID'),
            text: settings.get_string('spotify-client-id'),
            show_apply_button: false,
        });
        let syncingClientId = false;
        let lastSpotifyError = '';
        let loggingIn = false;
        let loggingOut = false;
        let prefsClosed = false;
        let spotifySecret = null;
        let spotifyAuth = null;

        const ensureSpotifyAuth = async () => {
            try {
                if (!spotifySecret) {
                    const {SpotifySecretStore} = await import('./lib/spotifySecret.js');
                    spotifySecret = new SpotifySecretStore();
                }
                if (!spotifyAuth) {
                    const {SpotifySignIn} = await import('./lib/spotifyLogin.js');
                    spotifyAuth = new SpotifySignIn({secretStore: spotifySecret});
                }
                return spotifyAuth;
            } catch (_e) {
                throw new Error(_('Spotify requires libsoup-3.0 and libsecret support.'));
            }
        };

        const spotifyStatusRow = new Adw.ActionRow({
            title: _('Account'),
            focusable: false,
            can_focus: true,
        });
        const spotifyActionBox = new Gtk.Box({
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });
        const spotifyLoginButton = new Gtk.Button({
            label: _('Log in'),
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
            focus_on_click: false,
        });
        setAccessibleLabel(spotifyLoginButton, _('Log in to Spotify'));
        const spotifyCancelButton = new Gtk.Button({
            label: _('Cancel'),
            valign: Gtk.Align.CENTER,
            visible: false,
            focus_on_click: false,
        });
        setAccessibleLabel(spotifyCancelButton, _('Cancel Spotify sign-in'));
        const spotifyLogoutButton = new Gtk.Button({
            label: _('Log out'),
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
            visible: false,
            focus_on_click: false,
        });
        setAccessibleLabel(spotifyLogoutButton, _('Log out of Spotify'));
        spotifyActionBox.append(spotifyCancelButton);
        spotifyActionBox.append(spotifyLoginButton);
        spotifyActionBox.append(spotifyLogoutButton);
        spotifyStatusRow.add_suffix(spotifyActionBox);

        const syncSpotify = () => {
            const connected = settings.get_boolean('spotify-connected');
            const clientId = (settings.get_string('spotify-client-id') ?? '').trim();
            const idValid = isValidClientId(clientId);
            if (clientId && !idValid)
                spotifyClientIdRow.add_css_class('error');
            else
                spotifyClientIdRow.remove_css_class('error');

            const busy = loggingIn || loggingOut;
            spotifyLoginButton.visible = !connected && !busy;
            spotifyLoginButton.sensitive = !connected && !busy && idValid;
            spotifyCancelButton.visible = loggingIn;
            spotifyLogoutButton.visible = connected && !loggingIn;
            spotifyLogoutButton.sensitive = connected && !busy;
            spotifyClientIdRow.sensitive = !connected && !busy;

            if (loggingIn)
                spotifyStatusRow.subtitle = _('Waiting for Spotify sign-in in your browser…');
            else if (loggingOut)
                spotifyStatusRow.subtitle = _('Signing out…');
            else if (lastSpotifyError)
                spotifyStatusRow.subtitle = lastSpotifyError;
            else if (connected)
                spotifyStatusRow.subtitle = _('Signed in (tokens stored in keyring)');
            else if (clientId && !idValid)
                spotifyStatusRow.subtitle = _('Enter the 32-character hexadecimal Client ID from your Spotify app.');
            else
                spotifyStatusRow.subtitle = _('Not signed in');
        };

        let spotifyClientRowSig = spotifyClientIdRow.connect('notify::text', () => {
            if (syncingClientId)
                return;
            syncingClientId = true;
            lastSpotifyError = '';
            settings.set_string('spotify-client-id', spotifyClientIdRow.text.trim());
            syncingClientId = false;
            syncSpotify();
        });
        let spotifyClientSettingSig = settings.connect('changed::spotify-client-id', () => {
            const val = settings.get_string('spotify-client-id');
            if (!syncingClientId && spotifyClientIdRow.text !== val) {
                syncingClientId = true;
                spotifyClientIdRow.text = val;
                syncingClientId = false;
            }
            syncSpotify();
        });
        let spotifyConnectedSig = settings.connect('changed::spotify-connected', syncSpotify);

        spotifyLoginButton.connect('clicked', async () => {
            if (loggingIn || loggingOut)
                return;
            const clientId = (settings.get_string('spotify-client-id') ?? '').trim();
            if (!isValidClientId(clientId))
                return;
            loggingIn = true;
            lastSpotifyError = '';
            syncSpotify();
            try {
                const auth = await ensureSpotifyAuth();
                if (prefsClosed) {
                    auth.destroy();
                    return;
                }
                await auth.login(clientId);
                settings.set_boolean('spotify-connected', true);
                settings.set_uint64('spotify-auth-rev', settings.get_uint64('spotify-auth-rev') + 1);
            } catch (e) {
                if (!prefsClosed) {
                    if (e?.code === 'port-in-use')
                        lastSpotifyError = _('Another program is using port %d. Close it and try again.').replace('%d', String(e.port));
                    else if (e?.code !== 'cancelled')
                        lastSpotifyError = e?.message ?? _('Spotify sign-in failed.');
                }
                settings.set_boolean('spotify-connected', false);
            } finally {
                loggingIn = false;
                if (!prefsClosed)
                    syncSpotify();
            }
        });
        spotifyCancelButton.connect('clicked', () => spotifyAuth?.cancelLogin());
        spotifyLogoutButton.connect('clicked', async () => {
            if (loggingIn || loggingOut)
                return;
            loggingOut = true;
            lastSpotifyError = '';
            // Mark signed out first so the Shell stops refreshing before keyring clear.
            settings.set_boolean('spotify-connected', false);
            settings.set_uint64('spotify-auth-rev', settings.get_uint64('spotify-auth-rev') + 1);
            syncSpotify();
            let auth = null;
            try {
                auth = await ensureSpotifyAuth();
                // Signing out still clears the keyring if the window closed
                // meanwhile; the user asked for it.
                const res = await auth.logout();
                if (!res?.ok && !prefsClosed)
                    lastSpotifyError = res?.message ?? _('Could not clear Spotify keyring tokens.');
            } catch (e) {
                if (!prefsClosed)
                    lastSpotifyError = e?.message ?? _('Could not clear Spotify keyring tokens.');
            } finally {
                loggingOut = false;
                // Closing destroys only what existed then, so an object made
                // while the window was closing is destroyed here.
                if (prefsClosed)
                    auth?.destroy();
                else
                    syncSpotify();
            }
        });
        syncSpotify();

        // Selectable, so it can be copied into the Spotify dashboard exactly.
        const spotifyRedirectRow = new Adw.ActionRow({
            title: _('Redirect URI'),
            subtitle: REDIRECT_URI,
            subtitle_selectable: true,
            focusable: false,
            can_focus: true,
        });

        spotify.add(spotifyRedirectRow);
        spotify.add(spotifyClientIdRow);
        spotify.add(spotifyStatusRow);
        page.add(spotify);

        // --------------------------------------------------------------- Lyrics
        const lyrics = new Adw.PreferencesGroup({title: _('Lyrics')});
        const lyricsRow = new Adw.SwitchRow({
            title: _('Show lyrics'),
            subtitle: _("Looks up lyrics on lrclib.net when you open them in the card. Sends the song's title, artist, album and length."),
        });
        settings.bind('lyrics-enabled', lyricsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        lyrics.add(lyricsRow);
        page.add(lyrics);

        window.add(page);
        _defocusStructuralContainers(page);

        window._hippocrenePrefs = {
            settings,
            page,
            cssProvider,
            motionRow,
            widthRow,
            shortcutRow,
            shortcutLabel,
            recordButton,
            clearButton,
            conflictRow,
            hideMediaRow,
            liveLevelsRow,
            helperNoticeRow,
            lyricsRow,
            spotifyGroup: spotify,
            spotifyRedirectRow,
            spotifyClientIdRow,
            spotifyStatusRow,
            spotifyLoginButton,
            spotifyCancelButton,
            spotifyLogoutButton,
            openShortcutDialog,
            get activeDialog() {
                return activeDialog;
            },
        };

        window.connect('close-request', () => {
            prefsClosed = true;
            if (display && cssProvider)
                Gtk.StyleContext.remove_provider_for_display(display, cssProvider);
            window.remove_css_class('hippocrene-prefs');
            spotifyAuth?.cancelLogin();
            spotifyAuth?.destroy();
            spotifyAuth = null;
            spotifySecret = null;
            if (activeDialog) {
                activeDialog.destroy();
                activeDialog = null;
            }
            if (motionRowSig) {
                motionRow.disconnect(motionRowSig);
                motionRowSig = 0;
            }
            if (motionSettingSig) {
                settings.disconnect(motionSettingSig);
                motionSettingSig = 0;
            }
            if (shortcutSig) {
                settings.disconnect(shortcutSig);
                shortcutSig = 0;
            }
            if (spotifyClientRowSig) {
                spotifyClientIdRow.disconnect(spotifyClientRowSig);
                spotifyClientRowSig = 0;
            }
            if (spotifyClientSettingSig) {
                settings.disconnect(spotifyClientSettingSig);
                spotifyClientSettingSig = 0;
            }
            if (spotifyConnectedSig) {
                settings.disconnect(spotifyConnectedSig);
                spotifyConnectedSig = 0;
            }
            window._hippocrenePrefs = null;
            return false;
        });
    }
}
