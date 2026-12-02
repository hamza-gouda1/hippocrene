#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
"""Check that the liquid's glow has no rectangular edge.

    tools/qa/aura.py OUT_DIR

Measures the glow a few pixels inside each side of the liquid's buffer, against
the background just outside it, in the images from the `aura` scene. A glow
that is still visible there gets cut off in a rectangle. Exits 1 if any side
is more than 2 levels brighter.
The top is skipped: it is the edge of the screen. Needs Pillow.
"""

import json
import pathlib
import sys

from PIL import Image

LIMIT = 2
# A glow that still shows this far inside the buffer ends in a visible box.
INSET = 7


def lit(image, inside, outside):
    """How much brighter the buffer is than the background just outside it."""
    a = image.getpixel(inside)
    b = image.getpixel(outside)
    return max(x - y for x, y in zip(a, b))


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    out = pathlib.Path(sys.argv[1])
    boxes = json.loads((out / "result.json").read_text(encoding="utf-8"))["boxes"]
    worst = 0
    for name, (x, y, width, height) in boxes.items():
        image = Image.open(out / f"{name}.png").convert("RGB")
        x, y, width, height = (round(v) for v in (x, y, width, height))
        right, bottom = x + width - 1, y + height - 1
        steps = []
        for t in range(5, 96, 10):
            row = y + max(1, height * t // 100)
            column = x + width * t // 100
            steps.append(lit(image, (x + INSET, row), (x - 3, row)))
            steps.append(lit(image, (right - INSET, row), (right + 3, row)))
            steps.append(lit(image, (column, bottom - INSET), (column, bottom + 3)))
        print(f"{name:6} glow left {INSET} px inside the buffer edge: {max(steps)}")
        worst = max(worst, max(steps))
    return 0 if worst <= LIMIT else 1


if __name__ == "__main__":
    sys.exit(main())
