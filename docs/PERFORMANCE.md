# Performance

This document records measured memory, frame-rate, contrast, soak, and helper benchmarks for Hippocrene alongside the hardware, method, and known measurement limits.

## Test environment & method

- **Hardware / OS:** Ubuntu 24.04, Linux kernel `7.0.13`, 24 CPU threads, 15 GiB RAM, Intel Raptor Lake-S integrated graphics (Mesa EGL via `/usr/share/glvnd/egl_vendor.d/50_mesa.json`, discrete GPU kept inactive).
- **Desktop stack under test:** Isolated headless GNOME Shell `46.0` (Mutter `46.2`) on Wayland (`1920x1200`), run via `tools/qa/run.sh` with private `$HOME`, runtime directory, system/session D-Bus, and keyfile GSettings.
- **Memory accounting method:**
  - Always forces two full garbage-collection cycles (`System.gc()` + `400 ms` settle) before reading `/proc/self/smaps_rollup` (`Pss`) and `/proc/self/fdinfo/*` (`drm-total-*`, deduplicated per `drm-client-id`).
  - All memory measurements occur **before** taking any `Shell.Screenshot` (capturing screenshots allocates extra compositor buffers that inflate PSS).
  - Baseline readings wait for GNOME Shell startup/overview settle before comparing extension vs control deltas.

## Shell + graphics memory budget (`<= 10.0 MB` limit)

### Alternating control vs extension pairs (5 runs each, Intel Mesa, headless)

Measured across 5 alternating control (`memcontrol`, plain animated widget loading zero Hippocrene code) vs extension (`membudget`) runs after replacing offscreen `Clutter.OffscreenEffect` / Cairo drawing areas in `Liquid` and `SeekBar` with direct-stage `Cogl.Pipeline` / `Clutter.Effect` rendering and adding `FlatBox`/`FlatWidget`/`FlatButton` (`vfunc_has_overlaps() { return false; }`):

| Configuration | Closed Total (`PSS + GPU`) | Open Total (`PSS + GPU`) |
|---|---|---|
| Control (`memcontrol`, median & range) | `-0.26 MB` (`-0.82 .. +0.50 MB`) | `+1.58 MB` (`+0.91 .. +3.07 MB`) |
| Extension (`membudget`, raw median & range) | **`7.08 MB`** (`6.19 .. 7.83 MB`; PSS `7.64`, GPU `-0.56`) | **`6.58 MB`** (`6.07 .. 7.10 MB`; PSS `8.63`, GPU `-2.09`) |
| Control-adjusted (`extension - control`, median & range) | **`7.01 MB`** (`6.71 .. 8.09 MB`) | **`5.16 MB`** (`3.25 .. 5.58 MB`) |

Approximately `~5.4 MB` of Shell PSS comes from Mesa's one-time GLSL compiler initialization; extension JS/GObject actors contribute `~2–3 MB`. Moving cover transitions onto direct-stage `ImageMeltEffect` eliminated a `+179.86 MB` GPU / `+23.38 MB` PSS spike observed earlier across 500 rapid offscreen cover FBO swaps.

### Full-feature `player` scene runs (`tools/qa/run.sh player`)

Graphics memory fell in every run, and a fall is not counted as a saving. **With the card open, Shell PSS alone reached 9.5–10.9 MB, over the `10.0 MB` limit**, so that budget is not yet met. With the card closed, it is met. Totals below subtract the graphics drop and are kept only as raw data:

| Configuration | `mbEnabled` | Closed Total (`PSS + GPU`) | Open Total (`PSS + GPU`) | FPS (Closed / Open / Paused) | Control & Extension Restart Slopes |
|---|---|---|---|---|---|
| With optional Spotify host | `0.9 MB` | **7.2 MB** (`8.3` − `1.1`) | **8.0 MB** (`10.3` − `2.3`) | `29.6` / `59.6` / `0` | Ctrl `0.015`, Ext `[-0.01, 0.001]` |
| Full release tree | `0.2 MB` | **7.3 MB** (`8.2` − `0.9`) | **7.5 MB** (`9.5` − `2.0`) | `29.6` / `60` / `0` | Ctrl `0.01`, Ext `[0.049, -0.028]` |

*Note on negative GPU deltas:* Mutter frees initial startup/overview buffers as frames advance; `drm-total-*` reflects net client buffer difference vs settled start, so subtracting it would hide the extension's own cost. `player.js` therefore counts any graphics drop as zero before checking the `<= 10.0 MB` limit.

## Restart leak & 1,000-cycle soak tests

| Test | Command | Scope | Measured Result |
|---|---|---|---|
| **200-cycle sequential restart** | `tools/qa/run.sh restarts` | 20 warm-up + 200 sequential disable/enable cycles for control then extension (10 blocks of 20) | `pssExtension: +0.00352 MB/cycle` (vs `+0.01312` control, net `-0.0096`), `gpuExtension: -0.00005 MB/cycle` (vs `-0.02005` control), `survivors: []` |
| **1,000-track Shell soak** | `tools/qa/run.sh soak` | 200 warm-up + 1,000 live MPRIS track switches across 2 players & 20 unique PNG covers (`gdk-pixbuf-thumbnailer`) | `totalDeltaMb: 0.56 MB` (`pssSlopePerStep: 0.00385`, `gpuSlopePerStep: 0.00086`), `fdDelta: 0`, `children: 1` (same as `baseChildren: 1`; thumbnailer reaped), `survivors: []` |
| **1,000-open Shell soak** | `tools/qa/run.sh soak` | 20 warm-up + 1,000 card opens/closes + drawer toggles | `totalDeltaMb: 4.01 MB` (`pssSlopePerStep: 0.00281`, `gpuSlopePerStep: 0.00211`), `fdDelta: -2`, `endChildren: 1`, `survivors: []` |
| **1,000-cycle helper process soak** | `./tests/run.sh` (`levels.test.js`) | 25 restarts + 1,000 dummy child `start()`/`stop()` cycles | Zero FD leaks (`openFds <= before + 2`), `0` leftover children |

## Headless open-card CPU measurement limit

In headless Mutter 46, virtual monitors have no physical VSync pacing — even with `1920x1200@60`, `Clutter.Timeline` `new-frame` fires unthrottled:

| Measurement mode (`1920x1200`) | Idle | Plain animated control | Hippocrene Closed (33 ms timer) | Hippocrene Open (`Liquid` timeline) |
|---|---|---|---|---|
| Default (`1920x1200`) | `0%` (`0 Hz`) | `19.6%` (`825.8 Hz`) | `6.6%` (`0 Hz`) | `50.8%` (`19,345.8 Hz`) |
| Refresh hint (`1920x1200@60`) | `0%` (`0 Hz`) | `21.4%` (`816.6 Hz`) | `5.2%` (`0 Hz`) | `46.2%` (`14,614.2 Hz`) |

Closed CPU is realistic (`3.4% – 5.4%` at `29.6 fps`) because the closed driver uses a 33 ms GLib timer. Open-card CPU in headless mode (`45% – 61%`) is an artefact of unthrottled headless timeline scheduling and is **not** representative of a 60 Hz / 120 Hz physical display; real-display CPU profiling remains a manual release check.

## Liquid contrast & edge sharpness

- **Text contrast (`tools/qa/run.sh liquid` + `tools/qa/contrast.py`):** **4.77:1 – 4.79:1** across open card, open notch, active shockwave, and pale cover scenes (budget `>= 4.5:1`).
- **Cover opacity (`tools/qa/run.sh cover` + `tools/qa/opaque.py`):** 282 sampled colours, largest green-blue difference `0` (no transparent cover bleed across melts).
- **Edge anti-aliasing (`tools/qa/run.sh edges` + `tools/qa/edges.py`):** 24 captures (`12` timed + `12` idle), **0 jagged images**, median gradient score `1.33`, lowest `1.29`.

## Sound helper (`hippocrene-levels`)

- **Short silence run:** **3.3 MB PSS**, reported application name `Hippocrene`, ID `io.github.hamza_gouda1.Hippocrene.Levels`, `stream.capture.sink=true`, zero lingering process after close (`3.3 MB <= 5.0 MB` budget).
- **Synthetic signal response (`cargo test --manifest-path helper/Cargo.toml`):** Pink noise (`-26`, `-14`, `-6 dBFS`) scales monotonically without premature clipping, 70 Hz kick bursts boost the bass band, and swept low/mid/high tones separate cleanly.
- **Not yet measured:** Helper CPU/memory under sustained real music inside a live desktop session, and perceptual tuning of band gains (`[+4, +10, +16] dB`).
