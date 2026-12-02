#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
"""Check that text edges stay smooth while the card is open.

    tools/qa/edges.py OUT_DIR

Counts partly lit pixels for each fully lit one in the title area of each image
from the `edges` scene. Text drawn over itself loses its partly lit pixels, so
the ratio falls. Exits 1 if any image falls well below the rest, or if most
images are jagged. Needs Pillow.
"""

import json
import pathlib
import statistics
import sys

from PIL import Image

def smoothness(path, card):
    x, y = card
    # Right of the cover, below the app name and above the timeline.
    image = Image.open(path).convert("L").crop((x + 184, y + 66, x + 422, y + 160))
    levels = image.histogram()
    bright = sum(levels[228:])
    if bright < 100:
        raise RuntimeError(f"{path.name}: no rendered bright text found ({bright} pixels)")
    return sum(levels[100:215]) / bright


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    out = pathlib.Path(sys.argv[1])
    result = json.loads((out / "result.json").read_text(encoding="utf-8"))
    values = {name: smoothness(out / f"{name}.png", result["card"])
              for name in result["names"]}
    # The median is a normal image even if a few are damaged.
    normal = statistics.median(values.values())
    bad = {name: value for name, value in values.items() if value < normal * 0.85}
    print(f"{len(values)} images, median {normal:.2f}, lowest {min(values.values()):.2f}")
    for name, value in bad.items():
        print(f"jagged: {name} {value:.2f}")
    return 1 if bad or normal < 0.6 else 0


if __name__ == "__main__":
    sys.exit(main())
