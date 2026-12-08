# Release Checks

Run all automated repository, runtime, packaging, and isolated GNOME Shell checks before tagging a release (`vX.Y.Z`), plus the manual checks that require a real display and desktop session.

## 1. Automated Non-GNOME Checks (Also Run in CI)

```bash
# Repository allowlist, SPDX headers, ShellCheck, JS/Python syntax, strict schemas, translations
./tools/check-repo.sh

# Rust audio-level helper checks
cargo fmt --manifest-path helper/Cargo.toml -- --check
cargo clippy --manifest-path helper/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path helper/Cargo.toml
cargo build --release --locked --offline --manifest-path helper/Cargo.toml

# Pure logic, D-Bus, artwork, Spotify mock-server, and helper process lifecycle tests
./tests/run.sh

# Isolated GTK 4 / Libadwaita Preferences smoke tests (Broadway)
./tools/qa/test-prefs.sh

# Isolated installer, uninstaller, interruption/rollback, and repeatable archive tests
./tests/test-install.sh

# Build and verify release archive into a temporary directory
tmp=$(mktemp -d)
./tools/package.sh --out-dir "$tmp"
unzip -l "$tmp/"*.shell-extension.zip
rm -rf -- "${tmp:?}"
```

## 2. Isolated GNOME Shell 46 QA Scenes (Local Release Gate)

Run one scene at a time inside an isolated headless GNOME Shell session on Intel Mesa, inspect the generated PNGs in each output folder, and delete temporary folders after checking:

```bash
export HPQA_EGL_VENDOR=/usr/share/glvnd/egl_vendor.d/50_mesa.json

# Core visual, pixel-verification, memory, and soak scenes
OUT=$(mktemp -d) && HPQA_TIMEOUT=330 tools/qa/run.sh player "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && HPQA_TIMEOUT=480 tools/qa/run.sh restarts "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && HPQA_TIMEOUT=480 tools/qa/run.sh soak "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && tools/qa/run.sh card "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && tools/qa/run.sh flight "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && tools/qa/run.sh spotify "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && tools/qa/run.sh gnome-media "$OUT" && rm -rf -- "${OUT:?}"

OUT=$(mktemp -d) && tools/qa/run.sh liquid "$OUT" && python3 -B tools/qa/contrast.py "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && tools/qa/run.sh cover "$OUT" && python3 -B tools/qa/opaque.py "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && tools/qa/run.sh edges "$OUT" && python3 -B tools/qa/edges.py "$OUT" && rm -rf -- "${OUT:?}"

# Compatibility matrix
OUT=$(mktemp -d) && tools/qa/run.sh compat-env "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && HPQA_KEYFILE=$'[org/gnome/desktop/interface]\nscaling-factor=uint32 2' tools/qa/run.sh compat-env "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && HPQA_KEYFILE=$'[org/gnome/mutter]\nexperimental-features=[\'scale-monitor-framebuffer\']' HPQA_PROBE_FRACTIONAL=1 tools/qa/run.sh compat-env "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && HPQA_RTL=1 tools/qa/run.sh compat-env "$OUT" && rm -rf -- "${OUT:?}"
OUT=$(mktemp -d) && HPQA_SIZE="1920x1200 1280x800" tools/qa/run.sh compat-env "$OUT" && rm -rf -- "${OUT:?}"
```

If local theme/extension copies are available, run `compat-bordeaux` and `compat-aiquota` via read-only `HPQA_THEME_CSS` and `HPQA_EXTRA_EXTS` variables without modifying live files.

## 3. Clean-Clone Check

Before tagging, clone the release branch into a fresh temporary directory and re-run both the non-GNOME suite and the GNOME scenes to confirm zero untracked local files are required:

```bash
tmp=$(mktemp -d)
git clone --branch "$(git branch --show-current)" . "$tmp/hippocrene"
(cd "$tmp/hippocrene" && ./tools/check-repo.sh && ./tests/run.sh && ./tools/qa/test-prefs.sh && ./tests/test-install.sh)
rm -rf -- "${tmp:?}"
```

## 4. Manual Real-Display Checks (`v0.1.7` Hardware Audit & Remaining Items)

Real-hardware verification on a live GNOME Shell 46.0 Wayland session (Intel Raptor Lake-S UHD `i915`, `1920x1200` @ `165 Hz` and `60 Hz`, Bordeaux 56 px CSS + `bordeaux-aura` + `just-perfection-desktop` + `blur-my-shell` + `espial` + `ubuntu-dock`):

1. **Real display rendering & idle/fullscreen settle — Verified (`v0.1.7`):** Paused closed notch settled to `1.30%` Shell CPU (`0.19%` `i915` render, `4.7` vol ctxt/s) at `165 Hz` (`5.59%` CPU / `2.15%` render at `60 Hz`), fullscreen window paused at `3.50%` CPU (`0.02%` render), closed playing with levels ran at `10.39%` CPU (`7.29%` render) at `60 Hz`, and `1.25x` fractional scaling + 10x live disable/enable completed with zero Hippocrene errors (`-0.42 MB` PSS, `-4` FDs). *Remaining:* isolated live open-card steady-state `60 fps` telemetry run.
2. **Real media players, mixer & SSRF cover/lyrics verification — Verified (`v0.1.7`):** Verified live Spotify desktop, Brave, `mpv` (`playerctl` pause/play), non-MPRIS `WebAudio Synth` (`paplay`), virtual sink switching (`0` logged device names), real `https://i.scdn.co` artwork decode (`184x184` in `272–310 ms`, `0` leftover thumbnailer processes, SSRF blocked loopback/link-local hosts), live Bordeaux screenshot text contrast (`9.42:1 – 11.27:1` worst card patches, `5.79:1 – 6.17:1` worst notch pad vs `#dfe2e8`), and live `https://lrclib.net` synced English (`49` lines) + Arabic (`39` lines, `Pango.Direction.RTL`) lyrics plus zero-socket teardown when `lyrics-enabled` is off.
3. **Real music with sound helper — Verified (`v0.1.7`):** Measured `hippocrene-levels` under live playback (`pw-top`, `24 kHz S16LE`, `QUANT=800`): `3.11–3.16 MB` PSS, `0.20%–0.33%` CPU, `WAIT=64.2–82.3 us`, `BUSY=24.6–74.3 us`, `W/Q=0.00`, `B/Q=0.00`, `ERR=0`, clean sink reconnection.
4. **Live Spotify PKCE session — Partially verified (`v0.1.7`):** Live PKCE login (`127.0.0.1:29173/callback`), Like toggle, and `"Up next"` queue rendering verified on live Spotify desktop playback. *Remaining:* signed-out logout/re-login keyring round-trip.
5. **Remaining manual checks:** Live Preferences shortcut recording, Orca screen-reader walk-through, live `Super+L` lock/unlock telemetry window, suspend/resume, and external multi-monitor hotplug.
