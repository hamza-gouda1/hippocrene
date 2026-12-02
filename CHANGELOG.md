# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Joined top-bar notch beside the GNOME Shell clock (`clock • player`) that contracts smoothly to fit the active title and expands when opened.
- Direct-stage GLSL liquid surface (`Liquid`) with exact-solution springs, drop-and-pour transition, tap/click shockwaves, edge specular lighting, and contrast enforcement (`TEXT_LUMINANCE_CAP`) keeping text at or above 4.5:1 luminance contrast.
- Full-app media & audio discovery combining MPRIS (`MprisWatcher`) and PipeWire/PulseAudio playback streams (`Mixer` via `Gvc`) without fabricating unsupported controls or fake per-app level bars.
- Animated cover art transitions: shader-driven cover melt (`ImageMeltEffect`), pointer 3D tilt, sideways throw-to-skip with elastic return (mouse & touch), single-owner notch-to-card cover flight (`CoverFlight`), and saturation reduction when paused.
- Calm non-beat timeline (`SeekBar`) with custom direct-stage shader wave, scrub preview, and accessible description/value exposure; morphing play/pause icon (`PlayIcon`) with direct-stage ring pulse; staggered blur/skew title transition (`TextSlide`); sound-only radial visualizer (`RadialVisual`) for non-MPRIS audio apps; OKLCH cover palette extraction (`palette.js`); and off-process cover decoding (`gdk-pixbuf-thumbnailer`) with size, timeout, content-type, redirect, and public-IP checks.
- Arabic and RTL script support using Pango shaping without splitting characters.
- Optional zero-crate Rust audio-level helper (`hippocrene-levels`) reading `@DEFAULT_MONITOR@` only (three bass/mid/treble bytes per frame, off by default, exits cleanly on pipe close or parent exit).
- GTK 4 / Libadwaita Preferences window (`prefs.js`) with Motion (`Full` / `Calm`), top-bar title width, recordable global toggle shortcut with GNOME conflict warnings, opt-in GNOME media-controls hider (`GnomeMediaHider`), opt-in sound reactivity toggle with clear microphone-indicator disclosure, and optional Spotify account setup.
- Optional Spotify integration (`SpotifyHost`, `spotifyAuth.js`, `spotifyClient.js`, `spotifySecret.js`): Like button with spark burst and collapsed-by-default `"Up next"` queue drawer using PKCE with loopback callback (`http://127.0.0.1/callback`), async Secret Service (`libsecret`) token storage, and zero loaded modules or background activity when signed out.
- User-local installer (`install.sh`), uninstaller (`uninstall.sh`), repeatable allowlisted zip packager (`tools/package.sh`), repository hygiene check (`tools/check-repo.sh`), unit tests (`tests/run.sh`), Preferences Broadway smoke test (`tools/qa/test-prefs.sh`), packaging tests (`tests/test-install.sh`), headless GNOME Shell QA harness (`tools/qa/run.sh`), translation template (`po/hippocrene.pot`), and Arabic translation (`po/ar.po`).
