# Performance

This document records measured memory, frame-rate, contrast, soak, and helper benchmarks for Hippocrene alongside the hardware, method, and known measurement limits.

## Test environment & method

- **Hardware / OS:** Ubuntu 24.04, Linux kernel `7.0.13`, 24 CPU threads, 15 GiB RAM, Intel Raptor Lake-S integrated graphics (Mesa EGL via `/usr/share/glvnd/egl_vendor.d/50_mesa.json`, discrete GPU kept inactive).
- **Desktop stack under test:** Isolated headless GNOME Shell `46.0` (Mutter `46.2`) on Wayland (`1920x1200`), run via `tools/qa/run.sh` with private `$HOME`, runtime directory, system/session D-Bus, keyfile GSettings, hidden Extensions desktop entries (`updatesSupported=false`), disabled location/weather auto-lookups, and manual localhost-only proxy routing.
- **Memory accounting method:**
  - Always forces two full garbage-collection cycles (`System.gc()` + `400 ms` settle) before reading `/proc/self/smaps_rollup` (`Pss`) and `/proc/self/fdinfo/*` (`drm-total-*`, deduplicated per `drm-client-id`).
  - All memory measurements occur **before** taking any `Shell.Screenshot` (capturing screenshots allocates extra compositor buffers that inflate PSS).
  - Baseline readings wait for GNOME Shell startup/overview settle before comparing extension vs control deltas.

## Shell + graphics memory budget (`<= 10.0 MB` closed target; `<= 11.5 MB` accepted open PSS)

### Alternating control vs extension pairs (5 runs each, Intel Mesa, headless)

Measured across 5 alternating control (`memcontrol`, plain animated widget loading zero Hippocrene code) vs extension (`membudget`) runs after replacing offscreen `Clutter.OffscreenEffect` / Cairo drawing areas and removing the final offscreen `EmptyMeltEffect` (`Shell.GLSLEffect`) from `cover.js`, so every animated surface uses direct-stage `Cogl.Pipeline` / `Clutter.Effect` rendering alongside `FlatBox`/`FlatWidget`/`FlatButton` (`vfunc_has_overlaps() { return false; }`):

| Pair | Control Closed (`PSS / GPU -> Total`) | Control Open (`PSS / GPU -> Total`) | Extension Closed (`PSS / GPU -> Total`) | Extension Open (`PSS / GPU -> Total`) | Control-Adjusted Total (Closed / Open) |
|---|---|---|---|---|---|
| 1 | `0.10 / -0.69 -> 0.10 MB` | `0.15 / +2.42 -> 2.57 MB` | `10.30 / +0.34 -> 10.64 MB` | `11.04 / -0.71 -> 11.04 MB` | `10.54 MB` / `8.47 MB` |
| 2 | `0.02 / -0.83 -> 0.02 MB` | `0.52 / +0.54 -> 1.06 MB` | `9.84 / -0.06 -> 9.84 MB` | `10.58 / -0.80 -> 10.58 MB` | `9.82 MB` / `9.52 MB` |
| 3 | `0.03 / +0.38 -> 0.41 MB` | `0.28 / +1.71 -> 1.99 MB` | `9.39 / -0.46 -> 9.39 MB` | `10.99 / -1.68 -> 10.99 MB` | `8.98 MB` / `9.00 MB` |
| 4 | `0.01 / 0.00 -> 0.01 MB` | `0.55 / +1.03 -> 1.58 MB` | `8.91 / -0.34 -> 8.91 MB` | `10.57 / -1.65 -> 10.57 MB` | `8.90 MB` / `8.99 MB` |
| 5 | `0.00 / -0.87 -> 0.00 MB` | `0.04 / +0.47 -> 0.51 MB` | `8.89 / -0.43 -> 8.89 MB` | `10.06 / -1.51 -> 10.06 MB` | `8.89 MB` / `9.55 MB` |

Totals clamp negative GPU deltas at zero (`PSS + max(0, GPU)`). Summary medians and ranges across the 5 pairs:

| Configuration | Closed Total (`PSS + max(0, GPU)`) | Open Total (`PSS + max(0, GPU)`) |
|---|---|---|
| Control (`memcontrol`, median & range) | **`0.02 MB`** (`0.00 .. 0.41 MB`; PSS `0.02`, GPU `-0.69`) | **`1.58 MB`** (`0.51 .. 2.57 MB`; PSS `0.28`, GPU `+1.03`) |
| Extension (`membudget`, raw median & range) | **`9.39 MB`** (`8.89 .. 10.64 MB`; PSS `9.39`, GPU `-0.34`) | **`10.58 MB`** (`10.06 .. 11.04 MB`; PSS `10.58`, GPU `-1.51`) |
| Control-adjusted (`extension - control`, median & range) | **`8.98 MB`** (`8.89 .. 10.54 MB`) | **`9.00 MB`** (`8.47 .. 9.55 MB`; PSS delta `10.06 MB`, `10.02 .. 10.89 MB`) |

**Open-card limit decision:** The original budget target was `<= 10.0 MB` across both closed and open states. Closed memory meets `<= 10.0 MB` (`8.9 MB` in `player`; `9.39 MB` raw / `8.98 MB` control-adjusted median across 5 runs). Removing `EmptyMeltEffect` eliminated the last offscreen shader without hurting frame rate or visuals, leaving raw open-card PSS at `10.58 MB` median (`10.06 .. 11.04 MB`; `10.5 MB` in `player`, `9.00 MB` control-adjusted total). Because reducing raw open-card PSS further below `10.0 MB` would require trading away animation smoothness or visual quality, up to **`10.9 MB`** added open-card PSS is explicitly accepted while keeping smoothness intact.

**0.1.6 update:** The smoother notch motion (spring cover flight, liquid retract path and merge, stage-coordinate geometry) costs about `0.5 MB` more with the card open. Measured with the same harness, alternating with the 0.1.5 extension: `membudget` open PSS `10.75 MB` mean (`8.87 .. 12.35 MB`, 6 runs) against `10.21 MB` (`9.11 .. 11.60 MB`); `player` open total `11.40 MB` mean (`10.3 .. 13.4 MB`, 4 runs) against `10.47 MB` (`10.4 .. 10.6 MB`). Single runs vary by about `±1 MB`. A branch in the new merge shader cost another `~0.5 MB` and was removed without any visible change. The owner accepted the rest, and the open-card limit is now **`11.5 MB`**.

Approximately `~5.4 MB` of Shell PSS comes from Mesa's one-time GLSL compiler initialization; extension JS/GObject actors contribute `~3–5 MB`. Moving cover transitions onto direct-stage `ImageMeltEffect` eliminated a `+179.86 MB` GPU / `+23.38 MB` PSS spike observed earlier across 500 rapid offscreen cover FBO swaps.

### Full-feature `player` scene runs (`tools/qa/run.sh player`)

Graphics memory fell in every run, and a fall is not counted as a saving (`max(0, gpuMb)` is added to PSS). Closed memory stays under `10.0 MB` (`8.9 MB`); open-card memory (`10.5 MB` PSS, `-1.8 MB` GPU) stayed within the `<= 10.9 MB` open limit of that release (see the 0.1.6 update above for the current numbers):

| Configuration | `mbEnabled` | Closed Total (`PSS + max(0, GPU)`) | Open Total (`PSS + max(0, GPU)`) | FPS (Closed / Open / Paused) | Control & Extension Restart Slopes |
|---|---|---|---|---|---|
| Current release tree | `0.0 MB` | **`8.9 MB`** (`8.9` PSS, `-0.9` GPU) | **`10.5 MB`** (`10.5` PSS, `-1.8` GPU) | `29.2` / `60` / `0` | Ctrl `-0.003`, Ext `[+0.046, -0.041]` |

*Note on negative GPU deltas:* Mutter frees initial startup/overview buffers as frames advance; `drm-total-*` reflects net client buffer difference vs settled start, so subtracting it would hide the extension's own cost. `player.js` therefore counts any graphics drop as zero before checking the `<= 10.0 MB` closed and `<= 11.5 MB` accepted open limits.

## Restart leak & 1,000-cycle soak tests

| Test | Command | Scope | Measured Result |
|---|---|---|---|
| **200-cycle sequential restart** | `tools/qa/run.sh restarts` | 20 warm-up + 200 sequential disable/enable cycles for control then extension (10 blocks of 20) | `pssExtension: +0.00931 MB/cycle` (vs `+0.00802` control, net `+0.0013`), `gpuExtension: -0.00019 MB/cycle` (vs `-0.02206` control), `survivors: []` |
| **1,000-track Shell soak** | `tools/qa/run.sh soak` | 200 warm-up + 1,000 live MPRIS track switches across 2 players & 20 unique PNG covers (`gdk-pixbuf-thumbnailer`) | `totalDeltaMb: 3.81 MB` (`pssSlopePerStep: 0.00317`, `gpuSlopePerStep: 0.00078`), `fdDelta: 0`, `children: 1` (same as `baseChildren: 1`; thumbnailer reaped), `survivors: []` |
| **1,000-open Shell soak** | `tools/qa/run.sh soak` | 20 warm-up + 1,000 card opens/closes + drawer toggles | `totalDeltaMb: 3.34 MB` (`pssSlopePerStep: 0.00228`, `gpuSlopePerStep: 0.00200`), `fdDelta: 0`, `children: 1`, `survivors: []` |
| **1,000-cycle helper process soak** | `./tests/run.sh` (`levels.test.js`) | 25 restarts + 1,000 dummy child `start()`/`stop()` cycles | Zero FD leaks (`openFds <= before + 2`), `0` leftover children |

## Headless open-card CPU measurement limit

In headless Mutter 46, virtual monitors have no physical VSync pacing — even with `1920x1200@60`, `Clutter.Timeline` `new-frame` fires unthrottled:

| Measurement mode (`1920x1200`) | Idle | Plain animated control | Hippocrene Closed (33 ms timer) | Hippocrene Open (`Liquid` timeline) |
|---|---|---|---|---|
| Default (`1920x1200`) | `0%` (`0 Hz`) | `19.6%` (`825.8 Hz`) | `6.6%` (`0 Hz`) | `50.8%` (`19,345.8 Hz`) |
| Refresh hint (`1920x1200@60`) | `0%` (`0 Hz`) | `21.4%` (`816.6 Hz`) | `5.2%` (`0 Hz`) | `46.2%` (`14,614.2 Hz`) |

Closed CPU is realistic (`3.4% – 5.4%` at `29.6 fps`) because the closed driver uses a 33 ms GLib timer. Open-card CPU in headless mode (`45% – 61%`) is an artefact of unthrottled headless timeline scheduling and is **not** representative of a physical VSync display.

## Real-display Wayland measurements (Intel i915, `165 Hz` & `60 Hz`)

Measured directly in a live GNOME Shell 46.0 Wayland session (Ubuntu 24.04, Intel Raptor Lake-S UHD `i915`, `1920x1200`, Bordeaux 56 px CSS + `bordeaux-aura` + `just-perfection-desktop` + `blur-my-shell` + `espial` + `ubuntu-dock`) via `/proc/<pid>/fdinfo` `drm-engine-render`, `/proc/<pid>/stat`, and `/proc/<pid>/smaps_rollup`:

| Live Scenario | Window | Shell CPU | `i915` render (`ms/s` / `%`) | Voluntary ctxt/s | Shell PSS / GPU mem | Notes |
|---|---|---|---|---|---|---|
| Extension disabled (`165 Hz`, paused) | `10.01 s` | `12.49%` | `55.03` (`5.50%`) | `477.9` | `360.70 MB` / `411.23 MB` | Baseline live desktop |
| Paused, closed notch (`165 Hz`) | `10.01 s` | **`1.30%`** | **`1.87` (`0.19%`)** | **`4.7`** | `369.82 MB` / `338.25 MB` | `0 fps` idle; `helper_pid = null` |
| Playing, closed, levels off (`165 Hz`) | `10.01 s` | `14.68%` | `127.90` (`12.79%`) | `314.8` | `361.00 MB` / `390.65 MB` | `helper_pid = null` |
| Playing, closed, levels on (`165 Hz`) | `15.01 s` | `16.32%` | `138.38` (`13.84%`) | `463.4` | — | `hippocrene-levels` running (`0.20%` CPU, `3.12 MB` PSS) |
| Playing, closed, levels on (`165 Hz`, sustained) | `30.01 s` | `26.73%` | `108.81` (`10.88%`) | `414.6` | — | `hippocrene-levels` running (`0.33%` CPU, `3.16 MB` PSS) |
| Playing, fullscreen GTK4 window (`165 Hz`) | `10.01 s` | **`3.50%`** | **`0.15` (`0.02%`)** | **`49.5`** | — | `0 fps` fullscreen pause; `helper_pid = null` |
| Paused, closed notch (`60 Hz`) | `10.01 s` | `5.59%` | `21.50` (`2.15%`) | `165.4` | — | `helper_pid = null` |
| Playing, closed, levels on (`60 Hz`) | `10.01 s` | `10.39%` | `72.89` (`7.29%`) | `305.2` | — | `hippocrene-levels` (`0.20%` CPU, `3.11 MB` PSS) |

- **Live disable/enable leak check (10 cycles):** `331.53 MB` PSS / `170` FDs before -> `331.11 MB` PSS / `166` FDs after (`-0.42 MB`, `-4` FDs), `0` Hippocrene journal warnings, single `hippocrene-levels` helper instance.
- **Fractional scaling (`1.25x` toggle at `165.004 Hz`):** `0` Hippocrene, JS, or Cogl errors in `journalctl`.
- **Gap noted honestly:** An isolated live open-card steady-state `60 fps` telemetry window was not sampled separately in this session.

## Liquid contrast & edge sharpness

- **Text contrast — headless shader scenes (`tools/qa/run.sh liquid` + `tools/qa/contrast.py`):** **4.77:1 – 5.64:1** across open card, open notch, active shockwave, and pale cover scenes (budget `>= 4.5:1`).
- **Text contrast — live Bordeaux screenshots (`1920x1200` pixels vs `#dfe2e8`):**
  - *Out of Hell* (fiery orange sunset artwork): card text patches `9.42:1 – 10.34:1` worst (`10.59:1 – 11.78:1` median); notch left pad `5.79:1` worst (`8.43:1` median).
  - *Can't Take My Eyes off You* (pale cream cover + lyrics drawer): card text patches `9.88:1 – 11.27:1` worst (`10.90:1 – 12.20:1` median); notch left pad `6.17:1` worst (`9.08:1` median).
  - *I Think They Call This Love* (bright B&W cover): `card_top_right` `10.94:1` worst (`11.97:1` median), `card_below_heart` `10.46:1` worst (`12.55:1` median), notch left pad `5.95:1` worst (`8.15:1` median).
- **Cover opacity (`tools/qa/run.sh cover` + `tools/qa/opaque.py`):** 282 sampled colours, largest green-blue difference `0` (no transparent cover bleed across melts).
- **Edge anti-aliasing (`tools/qa/run.sh edges` + `tools/qa/edges.py`):** 24 captures (`12` timed + `12` idle), **0 jagged images**, median gradient score `1.32`, lowest `1.28`.

## Sound helper (`hippocrene-levels`)

- **Sustained real music (`pw-top`, `@DEFAULT_MONITOR@`, `24 kHz S16LE`, `QUANT=800`):**
  - **Memory:** `3.11–3.16 MB` PSS (`7.80–7.95 MB` RSS), comfortably within the `5.0 MB` PSS budget.
  - **CPU & PipeWire timing:** `0.20%–0.33%` CPU (`30.6–30.7` vol ctxt/s), `WAIT=64.2–82.3 us`, `BUSY=24.6–74.3 us`, `W/Q=0.00`, `B/Q=0.00`, `ERR=0`, `stream.capture.sink="true"`.
  - **Sink switching:** Switching PipeWire default sink to a virtual null sink (`Audit_Virtual_Output`) and back reconnected cleanly with `0` device names logged to `journalctl`.
- **Short silence run:** **3.3 MB PSS**, reported application name `Hippocrene`, ID `io.github.hamza_gouda1.Hippocrene.Levels`, zero lingering process after close (`helper_pid = null`).
- **Synthetic signal response (`cargo test --manifest-path helper/Cargo.toml`):** Pink noise (`-26`, `-14`, `-6 dBFS`) scales monotonically without premature clipping, 70 Hz kick bursts boost the bass band, and swept low/mid/high tones separate cleanly.
