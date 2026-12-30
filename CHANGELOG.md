# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.9] - 2026-12-30

### Added
- **Morning (`Merlot-Day`) light-theme parity (`extension/lib/themeLogic.js`, `extension/lib/shaders.js`, `extension/lib/liquid.js`, `extension/lib/notch.js`, `extension/stylesheet.css`)**: Added panel-foreground luminance and color-scheme theme detection with full light-mode shader, border, scrim, and active lyric ink parity (`#1a1513` active over `#5a4a44` inactive on parchment).
- **Theme & parity QA coverage (`tests/themeLogic.test.js`, `tools/qa/harness/scenes/light-parity.js`)**: Added unit tests for theme detection and contrast sweeps plus a headless GNOME Shell light-parity scene.

### Changed
- **Control pills, hairline icons & flush RTL lyrics (`extension/lib/hairlineIcon.js`, `extension/lib/card.js`, `extension/stylesheet.css`)**: Refined control pills, added `1.55px` Cairo hairline icons, aligned RTL Arabic synced-lyric progress bars flush to the text direction, and locked static chip hover states in both dark and Morning themes.

## [0.1.8] - 2026-12-25

### Fixed
- Close the audio-level helper's stdout pipe immediately in `defaultSpawn` (`extension/lib/levels.js`) when stopped between reads or when an in-flight read completes concurrently with cancellation, and avoid scheduling pacing timers after stop or cancellation.

### Tests
- Add real-process regression tests in `tests/levels.test.js` covering bounded read pacing on burst output and pipe/child cleanup across repeated stops of a flooding helper.

## [0.1.7] - 2026-12-08

### Fixed
- Keep the liquid notch background actor at index `0` inside `Main.panel._centerBox` (`extension/lib/notch.js`) so sibling extensions that re-insert `dateMenu.container` via `child-added` (such as `just-perfection-desktop`) never hide the clock or notch controls behind the liquid canvas.
- Replace deprecated `St.ScrollView.vscroll.adjustment` with `St.ScrollView.vadjustment` in the lyrics scroll container (`extension/lib/card.js`), removing GNOME Shell 46 journal warnings.
- Keep the `.hippocrene-text-rtl` class synchronized inside `_text()` (`extension/lib/card.js`) so Arabic/RTL card titles and subtitles do not jump back to left alignment when `_applyAccent()` or theme updates trigger `style-changed`.

### Docs & QA
- Added late `child-added` index-0 `dateMenu` regression coverage to `tools/qa/harness/scenes/compat-env.js` and an accent-restyle RTL regression check to `tools/qa/harness/scenes/card.js`.
- Replaced headless showcase captures under `docs/images/` with live GNOME Shell 46.0 Wayland Bordeaux captures playing real Spotify tracks, synced English & Arabic RTL lyrics (`docs/images/player-arabic.png`), and Up next queue.
- Documented real Intel `i915` Wayland hardware benchmarks (`165 Hz` & `60 Hz`), live sound-helper metrics, live Bordeaux cover contrast checks, and remaining owner items in `README.md`, `docs/PERFORMANCE.md`, and `docs/RELEASE_CHECKS.md`.

## [0.1.6] - 2026-12-07

### Changed

- Smoother notch animations. The liquid opens and closes with less wobble and settles sooner, the pour is shorter, and the card's rows now land as the liquid comes to rest. The notch title widens and narrows in step with the notch.
- The cover flies between the top bar and the card on a spring, emerging inside the liquid as it opens and turning around smoothly if you close or reopen the card mid-flight.
- The card is centered under the whole notch, clock included, instead of under the player button.

### Fixed

- Reopening the card while it was closing yanked the liquid back to a drop first. It now continues from where it is.
- The liquid could stretch or slide sideways for a frame while the notch title changed width.
- When the player joined or left the clock, the notch could show the wrong height or a gap for one frame.
- Opening a drawer in the card (sound output, apps, queue, lyrics) made the card jump by a few pixels.

## [0.1.5] - 2026-12-05

### Added

- Lyrics in the card. With **Show lyrics** on in Preferences, a "Lyrics" drawer shows the song's lyrics from LRCLIB (lrclib.net) for any player. Time-synced lyrics highlight the current line and scroll with the song, right-to-left lines align right, and a manual scroll pauses the auto-scroll for a few seconds. It is off by default; when on, the song's title, artist, album and length are sent to lrclib.net only when the drawer is opened, once per song.

### Fixed

- A cover that failed to load, for example during a short network drop, stayed missing until the card was opened again. It is now tried again after 2, 8 and 30 seconds, and whenever the network comes back.
- The audio-levels reader could hang the test suite when a helper wrote faster than any real frame rate. It now reads at most every 10 ms, which never slows the real helper at 60 frames a second.

## [0.1.4] - 2026-12-04

### Fixed

- The Spotify "Up next" queue could say "Queue is empty" while Spotify's app showed a full queue. Right after Spotify starts or a track changes, Spotify's servers can still report the previous track or nothing playing, and the queue was asked for only once. The queue is now asked for again after 1, 2 and 4 seconds until Spotify reports the track that is playing. Spotify also reports nothing playing while it stays paused. The drawer then says Spotify hasn't shared the queue yet, instead of calling it empty, and loads it when playback resumes.

## [0.1.3] - 2026-12-04

### Added

- The Spotify "Up next" queue shows each song's album cover. Spotify's 64 px covers load only while the queue is open, each album once, and decode in the Shell without a separate process. A row shows its number until its cover arrives.

### Fixed

- Queue rows in Arabic and other scripts with tall lines no longer lose their second line, and their text now starts from the right edge.

## [0.1.2] - 2026-12-03

### Fixed

- Spotify sign-in now uses the fixed Redirect URI `http://127.0.0.1:29173/callback`. Spotify's dashboard refuses a loopback address without a port, so the address 0.1.1 asked users to register could not be added. If the port is busy, sign-in says so instead of moving to an address Spotify would reject. Preferences shows the address, ready to copy.
- Sign-in also asks for `user-read-playback-state`, which Spotify lists for reading the queue.

### Changed

- Browser sign-in moved to `spotifyLogin.js`, which only Preferences loads. The Shell no longer imports the callback listener or its synchronous random-number read.

## [0.1.1] - 2026-12-03

### Fixed

- The release archive no longer includes `schemas/gschemas.compiled`. GNOME 44 and later compile schemas on install, and extensions.gnome.org rejects 45+ packages that ship them.
- The Spotify keyring schema is no longer kept at module scope after the extension is disabled.

## [0.1.0] - 2026-12-02

### Added

- Joined top-bar notch beside the GNOME Shell clock (`clock • player`) that fits constrained titles with `fitNotchTitle` (dropping trailing bracketed groups, preserving LTR/RTL direction, and cutting only at word boundaries with ellipsis using Pango measurement) while keeping full titles inside the card.
- Direct-stage GLSL liquid surface (`Liquid`) with exact-solution springs, centered snapping drop-and-pour transition (`pourStream`, `u_stream`, `u_reach`), tap/click shockwaves, edge specular lighting, and contrast enforcement (`TEXT_LUMINANCE_CAP`) keeping text at or above 4.5:1 luminance contrast.
- Full-app media & audio discovery combining MPRIS (`MprisWatcher`) and PipeWire/PulseAudio playback streams (`Mixer` via `Gvc`) without fabricating unsupported controls or fake per-app level bars, plus Space and media-key card playback shortcuts, click-to-focus/launch app activation (`Shell.AppSystem` with MPRIS `Raise` fallback), and an audio output device chip with an inline output switcher (event-driven via Gvc, never polling or logging device names).
- Direct-stage animated cover transitions without offscreen shaders (`ImageMeltEffect`), pointer 3D tilt, sideways throw-to-skip with elastic return (mouse & touch), single-owner notch-to-card cover flight (`CoverFlight`) with visibility recovery, and saturation reduction when paused.
- Hardened HTTPS artwork TLS peer validation (unwrapping `Gio.TlsConnection.base_io_stream` before reading the socket remote address), widened JPEG EOI tail verification, loaded artwork preservation on empty-metadata track updates, and cooldown-limited retry on card open.
- Offline isolated GNOME Shell test environment (`tools/qa/run.sh`) with hidden Extensions update discovery, disabled automatic location/weather lookups, and manual loopback-only proxy isolation.
- Calm non-beat timeline (`SeekBar`) with custom direct-stage shader wave, scrub preview, and accessible description/value exposure; morphing play/pause icon (`PlayIcon`) with direct-stage ring pulse; staggered blur/skew title transition (`TextSlide`); sound-only radial visualizer (`RadialVisual`) for non-MPRIS audio apps; OKLCH cover palette extraction (`palette.js`); and off-process cover decoding (`gdk-pixbuf-thumbnailer`) with size, timeout, content-type, redirect, and public-IP checks.
- Arabic and RTL script support using Pango shaping without splitting characters.
- Optional zero-crate Rust audio-level helper (`hippocrene-levels`) reading `@DEFAULT_MONITOR@` only (three bass/mid/treble bytes per frame, off by default, exits cleanly on pipe close or parent exit).
- GTK 4 / Libadwaita Preferences window (`prefs.js`) with Motion (`Full` / `Calm`), top-bar title width, recordable global toggle shortcut with GNOME conflict warnings, opt-in GNOME media-controls hider (`GnomeMediaHider`), opt-in sound reactivity toggle with clear microphone-indicator disclosure, and optional Spotify account setup.
- Optional Spotify integration (`SpotifyHost`, `spotifyAuth.js`, `spotifyClient.js`, `spotifySecret.js`): Like button with spark burst and collapsed-by-default `"Up next"` queue drawer using PKCE with loopback callback (`http://127.0.0.1/callback`), async Secret Service (`libsecret`) token storage, and zero loaded modules or background activity when signed out.
- User-local installer (`install.sh`), uninstaller (`uninstall.sh`), repeatable allowlisted zip packager (`tools/package.sh`), repository hygiene check (`tools/check-repo.sh`), unit tests (`tests/run.sh`), Preferences Broadway smoke test (`tools/qa/test-prefs.sh`), packaging tests (`tests/test-install.sh`), headless GNOME Shell QA harness (`tools/qa/run.sh`), translation template (`po/hippocrene.pot`), and Arabic translation (`po/ar.po`).

[Unreleased]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.9...HEAD
[0.1.9]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/hamza-gouda1/hippocrene/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/hamza-gouda1/hippocrene/releases/tag/v0.1.0
