# Architecture

Hippocrene is a GNOME Shell 46 extension with one optional native audio-level helper.

| Part | Language | Runs in | Job |
|---|---|---|---|
| `extension/` | GJS, GLSL | `gnome-shell` / Preferences (GTK 4) | Interface, liquid shaders, media & volume controls, optional Spotify integration |
| `helper/` | Rust | its own process, only while enabled | Turns speaker output (`@DEFAULT_MONITOR@`) into three 8-bit frequency levels |

The Shell interface runs inside GNOME Shell's existing GJS runtime with zero added runtime engines. Sound analysis lives in a separate zero-crate Rust executable so blocking PipeWire/PulseAudio reads can never stall a frame or bring down GNOME Shell.

## Rules

1. **Never block the Shell.** File, network, D-Bus, keyring, and subprocess calls are async and take a `Gio.Cancellable` (a cancellable is never disconnected from inside its own handler, where GLib would deadlock). Nothing decodes untrusted full-size images on the main thread when `gdk-pixbuf-thumbnailer` is present.
2. **Everything is undone in `disable()`.** Components are registered in `HippocreneExtension._parts` in dependency order and destroyed in reverse (`Notch` is last in `_parts` so it tears down first). Every signal, timer, timeline, actor, effect, cancellable, and subprocess has a single owner with an idempotent `destroy()`.
3. **Nothing runs when nothing moves.** No polling loops. Open animations use `Clutter.Timeline` attached to mapped actors; closed animations use a 33 ms timer (~30 fps). Both stop immediately (0 fps) when still, paused, hidden, fullscreen, or when system animations are disabled.
4. **Logic is pure where possible.** Modules ending in `Logic.js`, plus `palette.js`, import no GObject/GNOME libraries and run under plain `gjs -m`.
5. **Outside data is untrusted.** MPRIS metadata, audio streams, artwork URIs, and HTTP responses are sanitized with safe defaults, never throw to callers, and never interpret track strings as Pango markup.
6. **Text is text.** Titles in any script (including Arabic RTL) stay intact inside Pango layouts — strings are never split per character for visual effects.

## Runtime & Module Map

All modules live under `extension/lib/` unless noted otherwise. Event emitters use `extension/lib/signals.js` (`Emitter`, `detachable`, `installSafeEmitter`, avoiding GNOME Shell's closure-heavy `EventEmitter` so SpiderMonkey CacheIR inline caches do not retain destroyed actors across restarts), and Shell integrations accept dependencies via constructors for isolated testing.

### Entry Point (`extension/extension.js`) & Visibility (`gnomeMedia.js`)

- `HippocreneExtension` constructs components bottom-up (`GnomeMediaHider`, `MprisWatcher`, `Mixer`, `Sources`, `Artwork`, `Levels`, `NowPlaying`, `SpotifyHost`, `Notch`), keeps `Notch` at `_parts.at(-1)`, and tears them down in reverse in `disable()`.
- `GnomeMediaHider` (`gnomeMedia.js`) implements opt-in *Hide GNOME's own media controls* (`hide-gnome-media`, default `false`). It checks that `Main.panel.statusArea.dateMenu._messageList._mediaSection` exposes expected properties before overriding `_shouldShow` cleanly on the instance (never mutating prototypes), preserves prior descriptors, restores the built-in notification player on toggle-off or `destroy()`, and automatically turns `hide-gnome-media` back off if GNOME Shell internals mismatch.
- `SpotifyHost` (`extension/extension.js`) watches `spotify-connected` (default `false`). When signed out, **no Spotify UI or transport modules are loaded**. When `spotify-connected` becomes `true`, it dynamically imports `spotifyClient.js` and `heartIcon.js`, attaches the client to `Notch`, and tears everything down cleanly on sign-out or `disable()`.

### Media Discovery, Mixer & Shared Model

- `mprisLogic.js`, `mpris.js`: `parseMetadata(dict)` enforces safe string clamping (512 code points without splitting UTF-16 surrogate pairs) and sanitizes capability/position fields. `_safeUnpack(variant)` converts 64-bit integer D-Bus variants outside `Number.MAX_SAFE_INTEGER` via `BigInt` (`variant.print(false)`) so oversized `mpris:length` values produce zero GJS rounding warnings. `MprisWatcher` emits `player-added`/`player-removed` only after initial properties load, coalesces `changed`, and handles disappearing D-Bus owners cleanly.
- `mixerLogic.js`, `mixer.js`: Pure label formatting and fallback icon candidate logic (`formatOutputLabel`, `outputIconCandidates`) paired with `Mixer` wrapping `Gvc.MixerControl`. Exposes playback streams (`id`, `name`, `appId`, `iconName`, `volume`, `muted`) excluding event sounds, available/active audio output devices with event-driven `setOutput(id)` switching (never changing outputs automatically, never polling, and never logging device names), plus debounced `outputRunning` (1.5 s onset delay, immediate off, `restartOutputDelay()` when the last media player pauses so tail audio is not misattributed). Emits `changed` and `output-changed`.
- `appLaunchLogic.js`, `notchTitleLogic.js`: Pure helpers resolving `.desktop` / WMClass app candidates for `Shell.AppSystem` (`resolveApp`, `canActivateApp`) and Pango-measured notch title fitting (`fitNotchTitle`, `stripTrailingBracketed`, `cleanDanglingTail`).
- `sourcesLogic.js`, `sources.js`: `mergeSources(players, streams, outputRunning)` matches MPRIS players to streams strictly by desktop entry, app ID, or exact case-insensitive name (leaving ambiguous streams separate). `pickActive` stabilizes selection cleanly; `Sources` keeps manual picks until the source vanishes or another media player starts playing.
- `nowPlayingLogic.js`, `nowPlaying.js`: `PositionClock` extrapolates track time deterministically between async `getPosition()` refreshes and `classifyCardKey` maps Space and media keys inside the open card. `NowPlaying` unifies the active entry, sanitized metadata (falling back to app name when title is empty), cover art + palette (preserving loaded art on empty-`artUrl` metadata updates for the same track, with automatic retries of a failed cover after 2, 8 and 30 s, and `retryArtwork()` recovery with a 5 s cooldown when the card opens or `Gio.NetworkMonitor` reports the network back), `track` URI/ID metadata for Spotify matching, and async playback/volume actions (`playPause`, `next`, `previous`, `seekTo`, `seekBy`, `toggleShuffle`, `cycleLoop`, `setVolume`, `toggleMute`, `raise`). Late artwork loads from previous tracks are discarded.

### Artwork Safety & Palette Extraction

- `artworkLogic.js`, `artwork.js`: Pure policy in `artworkLogic.js` restricts web artwork to `http:`/`https:` (plus `file:` for local players), rejects embedded credentials and invalid ports, limits redirects to 3 hops, refuses `https -> http` downgrades, restricts `Content-Type` (`image/*`, `application/octet-stream`, or absent), and blocks non-public IPs across IPv4/IPv6 (loopback, RFC 1918, link-local / cloud metadata `169.254.0.0/16`, CGNAT `100.64.0.0/10`, ULA `fc00::/7`, multicast, documentation ranges, and IPv4-mapped/compatible/NAT64 encodings).
- `Artwork` resolves hostnames upfront (supporting DI `resolver`), validates peer IP on `network-event` (`CONNECTED`) by unwrapping `Gio.TlsConnection.base_io_stream` before calling `get_remote_address()`, caps downloads at 8 MiB and 10 s, validates image tails (512-byte JPEG EOI scan), decodes full-size covers out-of-process in `gdk-pixbuf-thumbnailer` (using synchronous stream read on the small thumbnailed output to avoid `GTask` heap bloat, with an async 2-megapixel fallback if `gdk-pixbuf-thumbnailer` is unavailable), and caches at most two covers.
- `palette.js`: Quantizes up to 1,024 opaque pixels in OKLCH to return `[primary, deep, accent]`, guaranteeing >= 4.5:1 contrast for `primary` against `#171a21`, preserving mid-tone lightness on `deep` so shaders retain colour saturation, and falling back to a calm neutral palette for grey covers or `DEFAULT_PALETTE`.

### Direct-Stage GLSL Effects, Card, Cover & Joined Notch

All animated surfaces draw directly onto the Clutter stage via `Clutter.Effect`, shared `Cogl.Pipeline`s, and `Clutter.PipelineNode`, with zero `Shell.GLSLEffect` offscreen shaders (`EmptyMeltEffect` removed) so Shell + GPU memory stays low and text rendering remains crisp. Container rows inside the card use `FlatBox` / `FlatWidget` / `FlatButton` (`vfunc_has_overlaps() { return false; }`), and `CardMenu` installs `installSafeEmitter` on its prototype, grabs key focus on open so Space and media keys work immediately, hides `BoxPointer._border`, and strips foreign `popup-menu` / `popup-menu-content` classes so theme/blur extensions cannot duplicate capsules or shadows.

- `motionLogic.js`: Exact analytical spring solvers (`SpringRect` supporting per-axis damping `[0.65, 0.99, 0.6, 0.6]` open vs `0.6` close, stiffness `[190, 260, 210, 150]`, 3x stiffer open), `pourStream`, up to 4 shockwaves, `FramePacer`, audio envelope, pointer 3D cover tilt, sideways throw evaluation (`evaluateThrow`), `PLAY_POLYGONS` / `PAUSE_POLYGONS` morph interpolation, blur/skew text slide curves, and `interpolateFlightRect`.
- `shaders.js`, `liquid.js`: Liquid shader with centered snapping drop-and-pour (`0.14 s` drop, `0.44 s` snap, `68 px` drop size with `22 px` gap below the notch, `1.1 s` pour, narrow centered `u_stream`, break ripple, `top_guard`, `gap_mask`, and `u_reach` glow clipping), shockwaves, edge specular light, and `TEXT_LUMINANCE_CAP` contrast guard (>= 4.5:1). Closed buffer covers the notch only (`56 px` margin, ~30 fps timer); open buffer expands once (`72 px` margin, ~60 fps `Clutter.Timeline`); stops at 0 fps when settled or hidden.
- `cover.js`, `coverFlight.js`: `ImageMeltEffect` draws direct-stage noise-front melts between cover textures (remaining opaque throughout) and desaturates when paused, releasing old textures on completion; empty covers use an opaque `St.Bin` with explicit dark fill and CSS `border-radius` (no offscreen effect). `CoverFlight` creates a single temporary `.hippocrene-cover-flight` actor owned exclusively by `Notch`, shares `Cover`'s `Cogl.Texture2D` (preserving it cleanly via `hold()` across close->open reversals instead of re-uploading per transition), cancels cleanly on `notify::mapped` collapse or watchdog expiry, and dynamically tracks notch <-> card geometry within `<= 1 px` across mid-flight reversals, track changes, notch width changes, Calm mode, and monitor updates.
- `playIcon.js`, `radialVisual.js`, `seekBar.js`, `card.js`:
  - `PlayIcon` (`26x26` Cairo drawing area) smoothly morphs between play triangle and pause bars; paired with lazy direct-stage `PlayRingEffect` pulse on state changes.
  - `RadialVisual` draws an O(1) polar SDF ring around the app icon for sound-only streams using live levels when `live-levels` is running and gentle non-beat breathing otherwise (0 fps paused/hidden).
  - `SeekBar` draws a calm, non-beat direct-stage shader wave (lazy `SeekBarEffect` realized while card is visible), emits `seek-requested` on drag end, and exposes accessible `Atk.Value` + formatted description (`"<elapsed> of <total>"`).
  - `Card` binds controls dynamically to `model.can`, handles `handleKeyEvent(event)` for Space/media keys, resolves desktop apps via `appLaunchLogic.js` / `Shell.AppSystem` on `activateApp()` (MPRIS `Raise` fallback only when no desktop app exists, closing the card on activation), shows the active audio output chip with a collapsible output switcher drawer (mutually exclusive with app mixer and Spotify queue drawers), implements pointer/touch cover tilt & RTL-independent throw-to-skip, staggered blur+skew `TextSlide` (`Shell.BlurEffect` detached immediately after settling), collapsible multi-app mixer drawer, and optional lazy Spotify Like heart (`HeartIcon` + `Clutter.Timeline` sparks) and collapsed `"Up next"` scrollable queue drawer, whose rows show each item's cover in a rounded slot drawn by `ImageMeltEffect` (the row number until it loads).
- `notch.js`: Owns the joined panel button inside `Main.panel._centerBox`, the `Liquid` holder (kept first in `_centerBox`), `CardMenu` (a `PopupMenu` anchored to the player button while aligned to `_centerBox`), Pango-measured notch title fitting (`fitNotchTitle` + `Pango.find_base_dir` LTR/RTL alignment while preserving `accessible_name`), `BEFORE_REDRAW` geometry synchronization (tracking open drawer relayout cleanly), global shortcut registration, `CoverFlight` lifecycle/retry safety, card-open `retryArtwork()`, and `animations-enabled` handling.

### Sound Helper Reader (`levelsLogic.js`, `levels.js`) & Rust Helper (`helper/`)

- `helper/` (`src/main.rs`, `src/bands.rs`, `src/pulse.rs`) has **zero third-party crates**; all `unsafe` FFI (`libpulse-simple`, `prctl(PR_SET_PDEATHSIG)`) resides inside `pulse.rs` with documented safety invariants. Connects strictly to `@DEFAULT_MONITOR@`, writes 3-byte frames (`bass`, `mid`, `treble`) at 10–60 Hz (default 30 Hz) to stdout, and exits cleanly (`0` pipe closed, `2` usage, `3` connection failure, `4` audio stream lost).
- `Levels` spawns the helper asynchronously only when `start()` is requested, drops descriptors immediately on cancel/close, restarts with 1/2/4 s backoff before stopping, resets values to zero on stop, and ignores `restart()` when sound reactivity is disabled.

### Settings (`extension/prefs.js`, `prefsLogic.js`) & Optional Spotify (`spotify*.js`, `heartIcon.js`)

- `prefsLogic.js`, `prefs.js`: Pure keybinding parsing/conflict lookup across GNOME keybinding schemas + GTK 4 / Libadwaita preferences UI.
- **Process boundary for Spotify:**
  - **Preferences (`prefs.js` -> `SpotifySignIn` in `spotifyLogin.js`, `SpotifySecretStore`):** Owns interactive PKCE (`S256`) sign-in, launches the system browser only on button press, runs the single-shot HTTP listener on the registered `http://127.0.0.1:29173/callback` (a fixed port, because Spotify's dashboard refuses loopback addresses without one; a busy port is an error, never a fallback) (`state` verification, 8 KiB / timeout caps, static `default-src 'none'` page), stores tokens via async `libsecret`, and performs explicit sign-out (`logout()` clears keyring entries and bumps/resets GSettings).
  - **Lyrics (`LyricsHost` -> `LyricsClient` -> `Card`):** Loaded dynamically only when `lyrics-enabled` is `true`; `card.js` gets `lineIndexAt` from the host and never imports the lyrics modules. The card feeds the client the track (title, artist, album, length) and tells it when the drawer is open on a shown card. Only then does the client ask LRCLIB: `GET /api/get` when the album and length are known, else (or on 404/400) `GET /api/search` by title and artist, once more with decorations such as "- Remastered 2011" stripped. Answers, including "none" and "instrumental", are kept in an 8-entry LRU keyed by title, artist and album; errors are not kept. `lyricsLogic.js` parses LRC (several stamps per line, `[offset:]`, word stamps, bounded sizes). For synced lyrics the card runs one timer that fires when the next line starts, scaled by the playback rate, rescheduled by the card's position clock (seek, play/pause, rate) and removed when paused, closed or hidden; it scrolls the current line to a third of the drawer and holds off for 4 s after a manual scroll.
  - **GNOME Shell (`SpotifyHost` -> `SpotifyClient` -> `Card`):** Loaded dynamically only when `spotify-connected` is `true`. Imports only `SpotifyAuth` (refresh and sign-out) from `spotifyAuth.js`, never the sign-in listener. Uses async `libsecret` reads/refreshes (single-flight lock + token rotation) and calls Spotify Web API (`GET/PUT/DELETE /v1/me/library*`, `GET /v1/me/player/queue`) only when the card opens or tracks change while open. If the queue response names another track or nothing as playing, because Spotify's servers lag the player, it asks again after 1, 2 and 4 s and then shows what it has. Spotify also reports nothing while it stays paused, so a queue still waiting is asked for again when the player resumes (no polling, respects `Retry-After` on HTTP `429` via `msg.status_code`, cancels in-flight requests on close/track change, enforces `https://accounts.spotify.com` and `https://api.spotify.com` with `Soup.MessageFlags.NO_REDIRECT` and 256 KiB cap). While the queue is open it loads each album's 64 px cover once from `https://i.scdn.co` through its own `Artwork` loader (in-process decode up to 320 × 320 px, no palette, no cache of its own), drops the loader when the queue closes and the decoded covers when the card closes.
  - **Cross-process IPC:** Strictly non-secret GSettings keys (`spotify-client-id`, `spotify-connected`, `spotify-auth-rev`). Tokens never traverse D-Bus, GSettings, environment variables, files, or logs.

## Packaging & Release Scripts

- `install.sh` / `uninstall.sh`: User-local atomic install/uninstall with requirement checks, `--no-helper` support, signal/rollback cleanup, optional `--remove-settings`, and no live `gnome-extensions` calls.
- `tools/package.sh`: Builds deterministic, strictly allowlisted `.shell-extension.zip` archives (plus `SHA256SUMS`) and rejects hidden/extra files or native binaries via `--verify`.
- `tools/check-repo.sh`: Verifies public file allowlist, absence of secrets/home paths/artifacts, SPDX headers, ShellCheck, JS/Python syntax, strict schema compilation, and gettext catalogs.

## Budgets

These are release limits (measured results and methodology live in [docs/PERFORMANCE.md](docs/PERFORMANCE.md)):

| What | Limit |
|---|---|
| Helper memory (PSS) | `5 MB` |
| Added to GNOME Shell, including graphics buffers | `10 MB` closed (`10.9 MB` accepted open PSS) |
| Animation rate, card open / closed | `60 / 30 fps` |
| Frame callbacks when still | `0` |
| Text contrast, including during a shockwave | `4.5:1` |
| Growth after 1,000 track changes and 1,000 openings | None after warm-up |
