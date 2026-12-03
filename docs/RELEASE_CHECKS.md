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

## 4. Manual Real-Display Checks (Owner Sign-Off)

These items cannot be verified in a headless session without user hardware/accounts:

1. **Real display rendering & VSync CPU:** Measure open-card and closed-notch CPU usage and frame pacing under a physical 60 Hz / higher-refresh Wayland display.
2. **Real media players & mixer:** Verify Spotify desktop, Chromium/Brave media controls, `mpv`, games, and Bluetooth/USB output device switching.
3. **Real music with helper enabled:** Enable *React to sound*, confirm GNOME's microphone privacy indicator appears and clears cleanly on toggle-off, and evaluate `[+4, +10, +16] dB` band responsiveness against real music.
4. **Live Preferences shortcut recording & Accessibility:** Record/clear a global shortcut with real hardware keys and test Orca screen-reader announcements on seek bar, buttons, and Preferences rows.
5. **Live Spotify PKCE login:** Enter your own 32-hex Client ID (Development Mode + Premium, Redirect URI `http://127.0.0.1:29173/callback`), test Log in, Like/Unlike, `"Up next"` queue expansion, and Log out.
6. **Lock/unlock, suspend/resume & multi-monitor hotplug:** Confirm clean recovery and 0 fps while locked or suspended.
