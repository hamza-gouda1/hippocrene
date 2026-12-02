# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda

"""Checks frame-by-frame opening images for stream focus and clean separation."""

import json
import pathlib
import sys
from PIL import Image


def measure_frame(base_px, frame_px, notch, card):
    nx = int(notch["x"])
    nw = int(notch["width"])
    cx = nx + nw / 2.0
    gap_y0 = int(notch["y"] + notch["height"]) + 3
    gap_y1 = int(card["y"]) - 3
    if gap_y1 < gap_y0:
        gap_y1 = gap_y0

    bridged_total = 0
    bridged_wings = 0
    bridged_center = 0
    max_wing_delta = 0
    max_gap_delta = 0

    for x in range(nx, nx + nw):
        col_delta = 0
        for y in range(gap_y0, gap_y1 + 1):
            r0, g0, b0 = base_px[x, y][:3]
            r1, g1, b1 = frame_px[x, y][:3]
            # Compare brightness/green channel drop relative to closed baseline.
            d = max(abs(r1 - r0), abs(g1 - g0), abs(b1 - b0))
            if d > col_delta:
                col_delta = d
        if col_delta > max_gap_delta:
            max_gap_delta = col_delta
        is_wing = abs(x - cx) > 75
        if is_wing and col_delta > max_wing_delta:
            max_wing_delta = col_delta
        if col_delta > 42:
            bridged_total += 1
            if is_wing:
                bridged_wings += 1
            elif abs(x - cx) <= 45:
                bridged_center += 1

    return {
        "bridged_total": bridged_total,
        "bridged_wings": bridged_wings,
        "bridged_center": bridged_center,
        "max_gap_delta": max_gap_delta,
        "max_wing_delta": max_wing_delta,
    }


def main():
    if len(sys.argv) != 2:
        raise SystemExit("usage: pour.py DIR")
    out_dir = pathlib.Path(sys.argv[1])
    result = json.loads((out_dir / "result.json").read_text())
    notch = result["notch"]
    card = result["card"]

    base = Image.open(out_dir / "f-closed.png").convert("RGB").load()
    failures = []

    for name in result["frames"]:
        frame = Image.open(out_dir / f"{name}.png").convert("RGB").load()
        m = measure_frame(base, frame, notch, card)
        print(
            f"{name:<12s} total={m['bridged_total']:3d} "
            f"wings={m['bridged_wings']:3d} center={m['bridged_center']:3d} "
            f"maxDelta={m['max_gap_delta']:3d} wingMax={m['max_wing_delta']:3d}"
        )
        if m["bridged_wings"] > 0:
            failures.append(f"{name}: wing film detected ({m['bridged_wings']} cols, wingMax={m['max_wing_delta']})")
        if name == "f-022" and not (8 <= m["bridged_center"] <= 72):
            failures.append(f"{name}: expected narrow center stream 8..72 px (got {m['bridged_center']})")
        if name in ("f-050", "f-065", "f-085", "f-110", "f-calm-050", "f-noanim"):
            if m["bridged_total"] > 0:
                failures.append(f"{name}: notch still connected after snap ({m['bridged_total']} cols, maxDelta={m['max_gap_delta']})")

    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()
