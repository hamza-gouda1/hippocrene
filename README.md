# Hippocrene

**Hippocrene** is a liquid top-bar media player for GNOME Shell 46 that works with every application making sound on your laptop.

In Greek myth, Hippocrene is the spring on Mount Helicon that burst open when Pegasus struck the rock — sacred to the Muses, who gave music its name, and recalled in Keats's *"the true, the blushful Hippocrene"*, quietly linking liquid, music, and Bordeaux.

![Hippocrene open card and joined top-bar notch in isolated GNOME Shell 46](docs/images/player-open.png)

> All screenshots below were captured in an isolated headless GNOME Shell 46 session; the optional Spotify queue view uses a local mock API server.

## Screenshots

| Pour animation & liquid join | Arabic RTL track | Optional Spotify queue |
|---|---|---|
| ![Liquid pouring out of the notch](docs/images/player-pour.png) | ![Arabic track title and RTL layout](docs/images/player-arabic.png) | ![Optional Spotify Like and Up next queue drawer](docs/images/spotify-queue.png) |

## Features

- **Every sound source on your laptop:** Combines MPRIS media players (`MprisWatcher`) with PulseAudio/PipeWire playback streams (`Gvc.MixerControl`), shows the active audio output chip (`Mixer` / `Card`) with an inline switcher when multiple outputs exist (without polling or logging device names), lets you click the app name to focus or launch the app via `Shell.AppSystem`, and supports Space and media-key playback shortcuts while the card is open. Media apps show only the controls they actually support; sound-only apps (games, browsers without MPRIS, calls) display honest stream name, volume, mute, and a polar visualizer without inventing fake play buttons or per-app equalizer bars.
- **Joined notch (`clock • player`):** Sits beside GNOME's clock inside a single shared liquid pill, drops trailing bracketed suffixes and shortens long titles at word boundaries using Pango measurement while keeping text direction intact (leaving the card title full-length), and contracts/widens smoothly as the card opens or closes without taking over GNOME's calendar menu or hiding neighbouring indicators.
- **Direct-stage GLSL liquid & motion:** Draws directly onto the stage via `Cogl.Pipeline` / `Clutter.Effect` shaders with exact-solution springs, centered snapping drop-and-pour transition, tap/click shockwaves, edge specular light, noise-front cover melt, desaturated paused covers, pointer 3D cover tilt, sideways throw-to-skip with elastic return (mouse and touch), single-owner notch-to-card cover flight, morphing play/pause button with ring pulse, blur-and-skew title transition, and a calm, non-beat timeline wave. Respects GNOME's *Enable Animations* setting and an optional *Calm* mode, dropping to **0 fps** whenever settled, paused, hidden, or fullscreen.
- **Arabic & RTL support:** Text is rendered with Pango shaping without splitting strings into individual characters, keeping Arabic letter joining, directional alignment, and RTL panel mirroring intact.
- **Preferences (`prefs.js`):** Configure Motion (`Full` / `Calm`), top-bar title width (`80–320 px`), a recordable global card-toggle shortcut with live GNOME conflict warnings (unset by default), *Hide GNOME's own media controls* (off by default; restores cleanly if toggled off, disabled, or unsupported), and optional *React to sound*.
- **Optional Spotify extras:** When enabled by signing in with your own Spotify Developer Client ID, adds an optimistic Like heart with spark burst and a collapsed-by-default `"Up next"` queue drawer with album covers inside the card. When signed out, no Spotify modules, timers, processes, or requests load or run.
- **Optional lyrics:** With **Show lyrics** on in Preferences, a collapsed-by-default `"Lyrics"` drawer in the card shows the song's lyrics from [LRCLIB](https://lrclib.net), for any player. Time-synced lyrics highlight the current line and scroll with the song; Arabic and other right-to-left lines align right. Off by default; while off, no lyrics code loads and nothing is sent.

## Compatibility

| Target | Status | Notes |
|---|---|---|
| GNOME Shell **46** (Wayland) | Verified in isolated headless GNOME Shell 46.0 (Mutter 46.2) | Covers Bordeaux 56 px CSS, `bordeaux-aura`, `blur-my-shell`, `espial` / `aiquota` on the left panel, 2x HiDPI, 1.25x fractional scaling, RTL, two monitors, Overview, fullscreen, and lock-style disable/enable recovery. |
| GNOME Shell **47+** | **Untested** (`metadata.json` targets `["46"]` only) | Not declared compatible until verified on newer GNOME Shell releases. |
| Real hardware display, real music, live Spotify account | **Not yet tested** | Verified via automated suites, isolated Broadway Preferences smoke tests, and isolated headless Mutter scenes with synthetic players and a local mock Spotify server. |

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

Measured in an isolated headless GNOME Shell 46.0 (Mutter 46.2) session on Intel Raptor Lake-S Mesa graphics (`1920x1200`), collecting garbage before reading `/proc/self/smaps_rollup` PSS + kernel `drm-total-*` graphics buffers prior to screenshots. Full method and control comparisons are in [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

| Metric | Budget / Target | Latest Measured Result (`player` / `membudget` / `restarts` / `soak`) |
|---|---|---|
| Added Shell memory, PSS (card closed) | `<= 10.0 MB` with graphics | **8.9 MB** in `player` (`-0.9 MB` GPU); **`9.39 MB`** raw median (`8.89–10.64`) / **`8.98 MB`** control-adjusted across 5 runs |
| Added Shell memory, PSS (card open) | `<= 10.0 MB` original target (`<= 10.9 MB` accepted open PSS) | **10.5 MB** in `player` (`-1.8 MB` GPU); **`10.58 MB`** raw median (`10.06–11.04`) / **`9.00 MB`** control-adjusted total across 5 runs; accepted rather than trading off smoothness or visuals |
| Drawing rate (closed / open / paused) | `30` / `60` / `0 fps` | **29.2 fps** / **60 fps** / **0 fps** |
| 200-cycle disable/enable net slope | `<= 0.01 MB/cycle` | **`+0.00931 MB/cycle` PSS** (`+0.0013` vs control), **`-0.00019 MB/cycle` GPU**, `0` leaked objects |
| 1,000-track / 1,000-open Shell soak | Stable after warm-up | **`+3.81 MB`** / **`+3.34 MB`**, `0` delta FDs, `0` leaked objects |
| Contrast behind all text (shader cap) | `>= 4.5:1` | **4.77:1 – 5.64:1** (including pale covers & shockwaves) |
| Sound helper (`hippocrene-levels`, silence test) | `<= 5.0 MB` PSS | **3.3 MB** PSS (short silence run; real-music CPU pending real display) |

*Note:* Headless Mutter unthrottles timeline callbacks (`~800+ Hz` even on a minimal control animation), inflating headless open-card CPU. Valid open-card CPU figures require testing on a real display.

## Limitations

- Targets **GNOME Shell 46** only; GNOME Shell 47+ is untested.
- Headless QA tests cover synthetic players, mock D-Bus services, and a local mock Spotify HTTP server; real display VSync, real player quirks (Spotify desktop, Brave, mpv), real music level tuning, and live Spotify OAuth require testing in a real desktop session.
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
