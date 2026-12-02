#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
"""Check that nothing shows through a cover while it changes.

    tools/qa/opaque.py OUT_DIR

The `cover` scene melts a flat red cover into a flat white one over magenta.
Red and white only mix into colours with equal green and blue, so any
difference comes from the background. Exits 1 if it finds one. Needs Pillow.
"""

import pathlib
import sys

from PIL import Image

# The 200 px cover at (630, 330), without its antialiased edge and corners.
BOXES = ((632, 350, 828, 510), (650, 332, 810, 528))


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    image = Image.open(pathlib.Path(sys.argv[1]) / "flat.png").convert("RGB")
    gap = 0
    colours = set()
    for box in BOXES:
        if box[2] > image.width or box[3] > image.height:
            sys.exit(
                f"image too small ({image.width}x{image.height}) for sample box {box}"
            )
        for _, (red, green, blue) in image.crop(box).getcolors(maxcolors=1 << 24):
            gap = max(gap, abs(green - blue))
            colours.add((red, green, blue))
    print(f"{len(colours)} colours, largest green-blue difference {gap}")
    # One flat colour would mean the image missed the change.
    return 0 if gap <= 12 and len(colours) > 20 else 1


if __name__ == "__main__":
    sys.exit(main())
