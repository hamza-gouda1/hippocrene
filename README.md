# Hippocrene

**Hippocrene** is a liquid top-bar media player for GNOME Shell 46 that works with every application making sound on your laptop.

In Greek myth, Hippocrene is the spring on Mount Helicon that burst open when Pegasus struck the rock — sacred to the Muses, who gave music its name, and recalled in Keats's *"the true, the blushful Hippocrene"*, quietly linking liquid, music, and Bordeaux.

![Hippocrene open card and joined top-bar notch on GNOME Shell 46 Wayland](docs/images/player-open.png)

> Captured directly on a live GNOME Shell 46.0 Wayland desktop (`1920x1200`) with the Bordeaux theme and real Spotify playback, artwork, lyrics, and Up next queue.

## Screenshots

| Full Wayland top bar & desktop | Live synced lyrics drawer |
|---|---|
| ![Hippocrene in live GNOME Shell 46 Wayland top bar](docs/images/player-desktop.png) | ![Live time-synced lyrics drawer with real album artwork](docs/images/player-lyrics.png) |

| Arabic RTL track & synced lyrics | Optional Spotify queue |
|---|---|
| ![Arabic RTL track title and live synced Arabic lyrics](docs/images/player-arabic.png) | ![Optional Spotify Like and Up next queue drawer](docs/images/spotify-queue.png) |

## Features

- **Every sound source on your laptop:** Combines MPRIS media players (`MprisWatcher`) with PulseAudio/PipeWire playback streams (`Gvc.MixerControl`), shows the active audio output chip (`Mixer` / `Card`) with an inline switcher when multiple outputs exist (without polling or logging device names), lets you click the app name to focus or launch the app via `Shell.AppSystem`, and supports Space and media-key playback shortcuts while the card is open. Media apps show only the controls they actually support; sound-only apps (games, browsers without MPRIS, calls) display honest stream name, volume, mute, and a polar visualizer without inventing fake play buttons or per-app equalizer bars.
- **Joined notch (`clock • player`):** Sits beside GNOME's clock inside a single shared liquid pill, drops trailing bracketed suffixes and shortens long titles at word boundaries using Pango measurement while keeping text direction intact (leaving the card title full-length), and contracts/widens smoothly as the card opens or closes without taking over GNOME's calendar menu or hiding neighbouring indicators.
- **Direct-stage GLSL liquid & motion:** Draws directly onto the stage via `Cogl.Pipeline` / `Clutter.Effect` shaders with exact-solution springs, centered snapping drop-and-pour transition, tap/click shockwaves, edge specular light, noise-front cover melt, desaturated paused covers, pointer 3D cover tilt, sideways throw-to-skip with elastic return (mouse and touch), single-owner notch-to-card cover flight, morphing play/pause button with ring pulse, blur-and-skew title transition, and a calm, non-beat timeline wave. Respects GNOME's *Enable Animations* setting and an optional *Calm* mode, dropping to **0 fps** whenever settled, paused, hidden, or fullscreen.
- **Arabic & RTL support:** Text is rendered with Pango shaping without splitting strings into individual characters, keeping Arabic letter joining, directional alignment, and RTL panel mirroring intact.
- **Preferences (`prefs.js`):** Configure Motion (`Full` / `Calm`), top-bar title width (`80–320 px`), a recordable global card-toggle shortcut with live GNOME conflict warnings (unset by default), *Hide GNOME's own media controls* (off by default; restores cleanly if toggled off, disabled, or unsupported), and optional *React to sound*.
- **Optional Spotify extras:** When enabled by signing in with your own Spotify Developer Client ID, adds an optimistic Like heart with spark burst and a collapsed-by-default `"Up next"` queue drawer with album covers inside the card. Clicking a queue row switches to that track by stepping forward with MPRIS `Next` so your real playlist, album, and shuffle context stay intact. When signed out, no Spotify modules, timers, processes, or requests load or run.
- **Optional lyrics:** With **Show lyrics** on in Preferences, a collapsed-by-default `"Lyrics"` drawer in the card shows the song's lyrics from [LRCLIB](https://lrclib.net), for any player. Time-synced lyrics highlight the current line, scroll with the song, and jump to a line's timestamp when clicked; Arabic and other right-to-left lines align right. Off by default; while off, no lyrics code loads and nothing is sent.

## Compatibility

| Target | Status | Notes |
|---|---|---|
| GNOME Shell **46** (Wayland) | **Verified** on live GNOME Shell 46.0 Wayland (Intel `i915`, `1920x1200` @ `165 Hz` & `60 Hz`) and headless Mutter 46.2 | Live session tested Bordeaux 56 px CSS, `bordeaux-aura`, `just-perfection-desktop`, `blur-my-shell`, `espial`, live Spotify/mpv/non-MPRIS audio & sink switching, live `lrclib.net` lyrics, live Spotify PKCE + Like + Up next queue, 10x disable/enable, and `1.25x` fractional scaling. Headless QA additionally covers RTL notch geometry, two monitors, Overview, and 200-cycle / 1,000-track soaks. |
| GNOME Shell **47+** | **Untested** (`metadata.json` targets `["46"]` only) | Not declared compatible until verified on newer GNOME Shell releases. |
| Remaining live hardware / account edges | **Pending owner verification** | Isolated live open-card steady-state `60 fps` telemetry, lock/unlock (`Super+L`) live telemetry, external monitor hotplug, Orca screen-reader walk-through, and live Spotify logout/re-login round-trip have not been sampled separately on physical hardware. |

## Requirements

- **GNOME Shell 46**, `gjs`, `glib-compile-schemas` (`libglib2.0-bin`), `gdk-pixbuf-thumbnailer` (`libgdk-pixbuf2.0-bin`)
- **GTK 4 & Libadwaita** (`gir1.2-adw-1`, `gir1.2-gtk-4.0`) for Preferences
- **Optional Spotify integration:** `gir1.2-soup-3.0`, `gir1.2-secret-1`, and an unlocked Secret Service keyring (`gnome-keyring` / equivalent)
- **Optional sound helper (`hippocrene-levels`):** Rust (`cargo` / `rustc`) and PulseAudio simple client development headers (`libpulse-dev` on Ubuntu/Debian or `pulseaudio-libs-devel` on Fedora)

Hippocrene works completely without the Rust sound helper, using gentle non-beat motion instead.

## Installation

Install strictly for your own user (`~/.local/share/gnome-shell/extensions/hippocrene@hamza-gouda` or `$XDG_DATA_HOME/gnome-shell/extensions/hippocrene@hamza-gouda`). Never run `install.sh` with `sudo`.

```bash
# Build the optional Rust sound helper, compile schemas, and install atomically
./install.sh

# Or install without Rust / libpulse-dev (gentle motion; live sound unavailable)
./install.sh --no-helper
```

`install.sh` checks requirements first, preserves existing GSettings, replaces prior files atomically, and never runs `gnome-extensions` on your live desktop. To enable Hippocrene afterwards:

```bash
gnome-extensions enable hippocrene@hamza-gouda

# Optional: disable Media Controls if installed (check exact UUID via: gnome-extensions list --enabled)
gnome-extensions disable mediacontrols@cliffniff.github.com
```

On Wayland, log out and back in before enabling if GNOME Shell has not picked up newly installed files yet.

If you downloaded a `.shell-extension.zip` release archive instead, note that release archives do not ship compiled native binaries — the extension runs without `hippocrene-levels`, or you can clone the repository and run `./install.sh` to build the helper locally.

## Uninstallation

```bash
# Remove extension files while preserving your GSettings
./uninstall.sh

# Remove extension files AND reset all Hippocrene GSettings keys to defaults
./uninstall.sh --remove-settings
```

If Hippocrene is currently enabled, disable it first or afterwards with:

```bash
gnome-extensions disable hippocrene@hamza-gouda
```

Any Spotify keyring tokens can be cleared via **Log out** in Preferences before uninstalling, or removed from **Passwords and Keys** (`seahorse`).

## Optional Spotify setup

Hippocrene includes **no embedded Spotify Client ID** and only activates Spotify code after you explicitly sign in from Preferences:

1. Create your own app in the Spotify Developer Dashboard and register **`http://127.0.0.1:29173/callback`** as the Redirect URI, exactly as written. Spotify refuses `localhost` and a loopback address without a port. Preferences shows the same address, ready to copy. Sign-in listens on port 29173 only while you sign in; if another program holds that port, Preferences says so.
2. Copy your **32-character hexadecimal Client ID** into **Preferences -> Spotify -> Client ID** and click **Log in**. (Under Spotify's Development Mode rules, Development Mode apps require Spotify Premium.)
3. Complete sign-in in your browser. Tokens are exchanged using PKCE (no client secret) and stored solely in your system's Secret Service keyring via `libsecret`.

Spotify UI elements (`Like` heart and `"Up next"` queue) appear **only** while you are signed in, the active player is Spotify, and the active item is a real track (`spotify:track:...`) rather than an advert, podcast, or local file.

## Privacy & GNOME's microphone icon

- **Live sound is OFF by default.** Turning on **React to sound** in Preferences is an explicit choice; device changes never start listening on their own.
- **Speaker output only:** The Rust helper passes only the constant source `@DEFAULT_MONITOR@` to `libpulse-simple`. No CLI flag, environment variable, or fallback can request a microphone.
- **Why GNOME shows the microphone icon:** GNOME Shell displays its orange microphone privacy indicator whenever any PulseAudio/PipeWire stream opens a recording monitor, including loopback speaker monitors. Hippocrene never imitates another app ID or patches GNOME Shell's privacy indicator to hide it.
- **Zero retention:** Audio stays inside a single reused buffer and is overwritten on every read. Only three 8-bit frequency levels (`bass`, `mid`, `treble`) leave the helper over stdout. Nothing is recorded, logged, or uploaded.
- **Lyrics are OFF by default.** With **Show lyrics** on, opening the Lyrics drawer sends the song's title, artist, album and length to `https://lrclib.net`, once per song (the last 8 answers are kept in memory). Nothing is sent while the drawer is closed, and no account, cookie or identifier is involved.
- **No telemetry:** Hippocrene makes no update checks, analytics calls, or unsolicited network requests. Cover URLs over `http:`/`https:` are validated against public-IP/SSRF rules and decoded off-thread in `gdk-pixbuf-thumbnailer`.

## Measured performance

Memory budgets, 200-cycle disable/enable slope, and 1,000-track soaks were measured in an isolated headless GNOME Shell 46.0 (Mutter 46.2) session on Intel Raptor Lake-S Mesa graphics (`1920x1200`), collecting garbage before reading `/proc/self/smaps_rollup` PSS + kernel `drm-total-*` graphics buffers. Live desktop VSync CPU/GPU, sound-helper, and pixel-contrast figures were measured on the same Intel `i915` hardware in a live Wayland desktop session (`1920x1200` @ `165 Hz` and `60 Hz`). Full tables are in [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

| Metric | Budget / Target | Latest Measured Result |
|---|---|---|
| Added Shell memory, PSS (headless, card closed) | `<= 10.0 MB` with graphics | **9.7 MB** mean in `player` (`9.2–10.8`, 4 runs); **`10.5 MB`** mean in `membudget` (`8.8–11.3`, 6 runs) |
| Added Shell memory, PSS (headless, card open) | `<= 10.0 MB` original target (`<= 11.5 MB` accepted open PSS) | **11.4 MB** mean in `player` (`10.3–13.4`, 4 runs); **`10.75 MB`** mean in `membudget` (`8.9–12.4`, 6 runs); accepted rather than trading off smoothness or visuals |
| Real Wayland Shell CPU / GPU render (live `165 Hz`, paused closed) | `0 fps` idle settle | **1.30% CPU**, **1.87 ms/s** (`0.19%`) `i915` render, `4.7` vol ctxt/s (`5.59%` CPU / `2.15%` render at `60 Hz`), helper stopped |
| Real Wayland Shell CPU / GPU render (live `165 Hz`, fullscreen playing) | `0 fps` pause on fullscreen | **3.50% CPU**, **0.15 ms/s** (`0.02%`) `i915` render, helper stopped |
| Real Wayland Shell CPU / GPU render (live `60 Hz` / `165 Hz`, closed playing) | Smooth pacing | `60 Hz` with levels: **10.39% CPU** (`7.29%` render); `165 Hz` no-levels: **14.68% CPU** (`12.79%` render); `165 Hz` with levels: **16.32% CPU** over `15 s` (`26.73%` over `30 s`) |
| 200-cycle disable/enable net slope (headless) / 10x live cycle delta | `<= 0.01 MB/cycle` | **`+0.00931 MB/cycle` PSS** (`+0.0013` vs control), **`-0.00019 MB/cycle` GPU**, `0` leaked objects (headless); `-0.42 MB` PSS / `-4` FDs (10 live cycles) |
| 1,000-track / 1,000-open Shell soak (headless) | Stable after warm-up | **`+3.81 MB`** / **`+3.34 MB`**, `0` delta FDs, `0` leaked objects |
| Text contrast against live album covers & headless shader cap | `>= 4.5:1` | **9.42:1 – 11.27:1** worst card patches (**5.79:1 – 6.17:1** worst notch pad) on live Bordeaux covers; **4.77:1 – 5.64:1** in headless scenes |
| Sound helper (`hippocrene-levels`, live music @ `24 kHz S16LE`) | `<= 5.0 MB` PSS | **3.11–3.16 MB** PSS (`7.80–7.95 MB` RSS), **0.20%–0.33%** CPU, `0` PipeWire errors (`W/Q=0.00`, `B/Q=0.00`) |

*Note:* Headless Mutter unthrottles timeline callbacks (`~800+ Hz`), making headless open-card CPU unrealistic (`46–51%`); live Wayland measurements above verify true `0 fps` idle/fullscreen settling and closed-notch playback pacing, while an isolated live open-card steady-state `60 fps` capture was not run separately.

## Limitations

- Targets **GNOME Shell 46** only; GNOME Shell 47+ is untested.
- Headless QA covers RTL notch rendering, multi-monitor geometry, and 200-cycle/1,000-track soaks, while live hardware telemetry did not separately profile open-card steady-state CPU, lock/unlock (`Super+L`) state transitions, external monitor hotplug, Orca speech output, or a live Spotify logout/re-login round-trip.
- Spotify Development Mode is limited by Spotify's platform rules (owner Spotify Premium requirement and shared per-app quota).
- Per-app audio levels for non-MPRIS apps are not exposed individually by Gvc, so non-MPRIS apps show stream volume/mute and global speaker levels (when *React to sound* is on) rather than per-app bars.

## Development

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/RELEASE_CHECKS.md](docs/RELEASE_CHECKS.md) for module contracts and full QA scenes.

```bash
# Quick repo, Rust, unit, prefs, and install/package verification
./tools/check-repo.sh
./tests/run.sh
./tools/qa/test-prefs.sh
./tests/test-install.sh
cargo test --manifest-path helper/Cargo.toml
```

## Licence

Hippocrene is free software released under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
