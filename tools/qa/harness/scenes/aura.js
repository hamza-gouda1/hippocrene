// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// The liquid's glow at its strongest, closed and open. aura.py checks that it
// fades out before the edge of its buffer, so no rectangle shows around it.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Liquid} from '../lib/liquid.js';

const NOTCH = {x: 755, y: 8, width: 410, height: 40};
const CARD = {x: 740, y: 60, width: 440, height: 380};
const BRIGHT = [[1, 0.85, 0.55], [0.85, 0.35, 0.3], [1, 0.7, 0.4]];

export default async function ({wait, shot}) {
    const holder = new St.Widget({layout_manager: new Clutter.FixedLayout()});
    Main.layoutManager.uiGroup.add_child(holder);
    // The loudest beat the helper can report, on every frame.
    const liquid = new Liquid({parent: holder, energy: () => [1, 1, 1]});
    liquid.setPalette(BRIGHT);
    liquid.setNotch(NOTCH);
    liquid.setPlaying(true);
    const boxes = {};
    const box = () => [liquid.actor.x, liquid.actor.y, liquid.actor.width, liquid.actor.height];

    await wait(2500);
    boxes.closed = box();
    await shot('closed');
    liquid.open(CARD);
    await wait(2500);
    boxes.open = box();
    await shot('open');

    liquid.destroy();
    holder.destroy();
    await wait(300);
    return {failed: [], boxes};
}
