#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
"""Check text contrast in the images from the `liquid` scene.

    tools/qa/contrast.py OUT_DIR

Finds the brightest pixel anywhere text can appear and compares it with the
dimmest text colour. Exits 1 if any image is below 4.5:1. Needs Pillow.
"""

import pathlib
import sys

from PIL import Image

TEXT = (0xDF, 0xE2, 0xE8)
MINIMUM = 4.5
IMAGES = ("open", "shock", "pale")
# Text areas from scenes/liquid.js: inside the card's 18 px padding, and the
# line of text in the notch.
AREAS = {"card": (758, 62, 1162, 406), "notch": (775, 10, 1145, 24)}


def luminance(colour):
    def linear(value):
        value /= 255
        return value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4

    red, green, blue = (linear(v) for v in colour)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    out = pathlib.Path(sys.argv[1])
    text = luminance(TEXT) + 0.05
    worst = float("inf")
    for name in IMAGES:
        image = Image.open(out / f"{name}.png").convert("RGB")
        for area, box in AREAS.items():
            if box[2] > image.width or box[3] > image.height:
                print(f"{name:6} {area:6} crop {box} exceeds image size {(image.width, image.height)}")
                return 1
            colours = image.crop(box).getcolors(maxcolors=1 << 24)
            brightest = max(luminance(colour) for _, colour in colours)
            if brightest <= 0.002:
                print(f"{name:6} {area:6} area appears unrendered (brightest luminance {brightest:.5f})")
                return 1
            ratio = text / (brightest + 0.05)
            worst = min(worst, ratio)
            print(f"{name:6} {area:6} {ratio:5.2f}:1")
    return 0 if worst >= MINIMUM else 1


if __name__ == "__main__":
    sys.exit(main())
