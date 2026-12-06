// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

import {
    closeMergeFactor, FlightSpring, SpringRect, SpringValue, Waves, FramePacer, Envelope,
    approach, coverTilt, easeOutExpo, evaluateThrow, foldTime, guideFlightTarget,
    lerpPlayPolygons, needsFastPacing, normalizeNotchRect, PAUSE_POLYGONS, PLAY_POLYGONS,
    pourStream, shouldSkipDrop, TEXT_SLIDE_DELAY_BASE_MS, TEXT_SLIDE_DURATION_MS,
    TEXT_SLIDE_STAGGER_MS, trackTextSlide, WAVE_COUNT,
} from '../extension/lib/motionLogic.js';
import {check, finish} from './support/check.js';

const STIFF = [190, 250, 210, 150];
const near = (a, b, eps) => Math.abs(a - b) <= eps;

function travel(steps, seconds, damping = 0.6) {
    const s = new SpringRect();
    s.snap();
    s.aim(100, 200, 440, 400);
    for (let i = 0; i < steps; i++)
        s.step(seconds / steps, STIFF, damping);
    return s;
}

{   // the same motion at every refresh rate, and after one dropped frame
    const reference = travel(2400, 0.25);
    for (const steps of [1, 12, 15, 36]) {
        const s = travel(steps, 0.25);
        for (let i = 0; i < 4; i++) {
            check(near(s.pos[i], reference.pos[i], 1e-6), `position ${i} in ${steps} steps`);
            check(near(s.vel[i], reference.vel[i], 1e-4), `velocity ${i} in ${steps} steps`);
        }
    }
}

{   // velocity is the derivative of position
    const a = travel(1, 0.1);
    const b = travel(1, 0.1 + 1e-6);
    for (let i = 0; i < 4; i++)
        check(near((b.pos[i] - a.pos[i]) / 1e-6, a.vel[i], 0.5), `derivative ${i}`);
}

{   // overshoots, settles exactly where asked, and survives awkward input
    const s = new SpringRect();
    s.snap();
    s.aim(0, 0, 440, 0);
    let peak = 0;
    for (let i = 0; i < 240; i++) {
        s.step(1 / 60, STIFF, 0.6);
        peak = Math.max(peak, s.pos[2]);
    }
    check(peak > 450 && peak < 520, `overshoots a little (${peak.toFixed(1)})`);
    check(s.settled && near(s.pos[2], 440, 0.1), 'settles on its target');
    const before = s.pos[2];
    for (const dt of [0, -1, NaN])
        s.step(dt, STIFF, 0.6);
    check(s.pos[2] === before, 'ignores empty, negative and NaN time');
    s.aim(0, 0, 100, 0);
    s.step(60, STIFF, 1.5);
    check(near(s.pos[2], 100, 1e-6), 'stays stable over a minute in one step');
}

{   // shockwaves, reset, and invalid inputs
    const w = new Waves();
    check(!w.active && w.data.length === WAVE_COUNT * 4, 'starts still');
    for (let i = 0; i <= WAVE_COUNT; i++)
        w.add(i, i, 5);
    check(w.data[0] === WAVE_COUNT && w.data[3] === 1, 'replaces the oldest and limits power');
    w.add(10, 10, NaN);
    w.add(10, 10, 0);
    w.add(10, 10, -1);
    check(w.data[0] === WAVE_COUNT, 'ignores NaN, zero and negative shockwaves');
    w.step(NaN);
    w.step(-1);
    w.step(0);
    check(Number.isFinite(w.data[2]) && w.data[2] === 0, 'invalid wave dt does not corrupt age');
    w.step(1);
    check(w.active && w.data[2] === 1, 'ages');
    w.step(2);
    check(!w.active, 'ends');
    w.add(1, 2, 0.5);
    w.clear();
    check(!w.active, 'clear stops all waves');
}

function paced(hz, fps, seconds, jitterUs = 0) {
    const pacer = new FramePacer(fps);
    let frames = 0;
    let total = 0;
    for (let i = 0; i < hz * seconds; i++) {
        const jitter = jitterUs * (i % 2 ? 1 : -1);
        const dt = pacer.tick(1e6 + i * 1e6 / hz + jitter);
        frames += dt > 0 ? 1 : 0;
        total += dt;
    }
    return {rate: frames / seconds, total};
}

{   // the cap holds on common displays, without halving a 60 Hz one
    for (const [hz, fps] of [[60, 60], [120, 60], [144, 60], [165, 60], [240, 60], [60, 30], [144, 30]]) {
        const {rate, total} = paced(hz, fps, 10, 400);
        check(near(rate, fps, 1), `${hz} Hz capped at ${fps}: ${rate}`);
        check(near(total, 10, 0.1), `${hz} Hz keeps real time: ${total.toFixed(3)}`);
    }
    check(near(paced(48, 60, 10).rate, 48, 0.2), 'a slower display uses every frame');
    const pacer = new FramePacer(60);
    pacer.tick(0);
    const s = new SpringRect();
    check(s.speed === 0 && s.settled, 'initial spring speed is zero and settled');
    s.aim(10, 0, 100, 0);
    check(!s.settled, 'unsettled after aim');
    s.step(0.05, STIFF, 0.6);
    check(s.speed > 0 && !s.settled, 'moving spring reports positive speed');
}

{   // FramePacer handles dynamic rate, reset, NaN and invalid rate
    const p = new FramePacer(60);
    check(p.tick(NaN) === 0, 'ignores NaN timestamp');
    check(near(p.tick(0), 1 / 60, 1e-9), 'first valid tick returns 1/60');
    p.setRate(30);
    check(p.tick(20_000) > 0, 'first frame after initial 60 fps interval lands at 20ms and sets 30 fps interval');
    check(p.tick(40_000) === 0, 'rate change to 30 fps blocks 40ms frame');
    check(p.tick(54_000) > 0, '30 fps accepts 54ms frame');
    p.reset();
    check(near(p.tick(0), 1 / 60, 1e-9), 'reset starts fresh');
    p.setRate(0);
    check(Number.isFinite(p._interval) && p._interval > 0, 'invalid fps falls back cleanly');
}

function beat(loud, quiet) {
    const env = new Envelope();
    let top = 0;
    let bottom = 1;
    for (let i = 0; i < 600; i++) {
        const v = env.step([i % 15 < 3 ? loud : quiet, 0, 0], 1 / 30)[0];
        if (i > 300) {
            top = Math.max(top, v);
            bottom = Math.min(bottom, v);
        }
    }
    return {top, bottom};
}

{   // loud, compressed music still moves, and quiet music moves as well
    for (const [loud, quiet] of [[0.92, 0.76], [0.5, 0.34]]) {
        const {top, bottom} = beat(loud, quiet);
        check(top - bottom > 0.45, `beat ${quiet}-${loud}: ${bottom.toFixed(2)} to ${top.toFixed(2)}`);
    }
    const env = new Envelope();
    for (let i = 0; i < 300; i++)
        env.step([0.8, 0.8, 0.8], 1 / 30);
    check(env.values.every(v => v < 0.15), 'a steady tone does not pulse');
    for (let i = 0; i < 90; i++)
        env.step([0, 0, 0], 1 / 30);
    check(env.values.every(v => v === 0), 'silence returns to exactly zero');
    env.step([NaN, Infinity, -4], 1 / 30);
    check(env.values.every(v => v >= 0 && v <= 1), 'bad levels stay in range');
    env.step([0.8, 0.4, 0.2], 0.1);
    const snap = [...env.values];
    env.step([0.9, 0.9, 0.9], NaN);
    env.step(null, -1);
    check(env.values.every((v, i) => v === snap[i]), 'invalid envelope dt preserves finite state');
    env.reset();
    check(env.values.every(v => v === 0), 'reset clears envelope');
}

{   // the clock stays small, wraps negative values and handles bad inputs
    let last = foldTime(0, 900);
    let biggest = 0;
    let inRange = true;
    for (let t = 0; t < 4000; t += 0.05) {
        const v = foldTime(t, 900);
        biggest = Math.max(biggest, Math.abs(v - last));
        inRange &&= v >= 0 && v <= 900;
        last = v;
    }
    check(inRange, 'folded time stays in range');
    check(biggest < 0.0501, `folded time is continuous (${biggest})`);
    check(foldTime(-10, 900) >= 0 && foldTime(-10, 900) <= 900, 'negative clock stays in 0..limit');
    check(foldTime(NaN, 900) === 0 && foldTime(10, 0) === 0 && foldTime(10, -5) === 0, 'invalid foldTime returns 0');
}

check(near(1 - approach(5, 0.2), (1 - approach(5, 0.1)) ** 2, 1e-12), 'easing does not depend on step size');
check(approach(0, 0.1) === 0 && approach(5, 0) === 0 && approach(5, -1) === 0 && approach(5, NaN) === 0,
    'invalid approach returns 0');

{   // coverTilt: corners, center, clamping, calm and NaN
    const c = coverTilt(0, 0);
    check(c.rotX === 0 && c.rotY === 0 && near(c.scale, 1.04, 1e-9), 'coverTilt center');
    const tl = coverTilt(-0.5, -0.5);
    check(near(tl.rotX, 11, 1e-9) && near(tl.rotY, -11, 1e-9), 'coverTilt top-left');
    const br = coverTilt(2, 2);
    check(near(br.rotX, -11, 1e-9) && near(br.rotY, 11, 1e-9), 'coverTilt clamps outside bounds');
    const calm = coverTilt(0.5, -0.5, true);
    check(near(calm.rotY, 11 * 0.35, 1e-9) && near(calm.scale, 1.014, 1e-9), 'coverTilt scales down in calm');
    const bad = coverTilt(NaN, 0.2);
    check(bad.rotX === 0 && bad.rotY === 0 && bad.scale === 1, 'coverTilt NaN resets');
}

{   // evaluateThrow: thresholds, flick velocity, direction, scale and capabilities
    check(evaluateThrow({dx: -47, velocity: 0, canNext: true}) === 0, 'below distance threshold does not skip');
    check(evaluateThrow({dx: -48, velocity: 0, canNext: true}) === 1, 'throw left skips next');
    check(evaluateThrow({dx: 48, velocity: 0, canPrevious: true}) === -1, 'throw right skips previous');
    check(evaluateThrow({dx: -20, velocity: -450, canNext: true}) === 1, 'fast aligned flick triggers skip');
    check(evaluateThrow({dx: -20, velocity: 500, canNext: true}) === 0, 'opposing velocity does not flick-trigger');
    check(evaluateThrow({dx: -19, velocity: -900, canNext: true}) === 0, 'tiny movement never flick-triggers');
    check(evaluateThrow({dx: -48, scale: 2, canNext: true}) === 0, '2x scale scales distance threshold');
    check(evaluateThrow({dx: -96, scale: 2, canNext: true}) === 1, '2x scale triggers at 96px');
    check(evaluateThrow({dx: -60, canNext: false, canPrevious: true}) === 0, 'next blocked by capability');
    check(evaluateThrow({dx: 60, canNext: true, canPrevious: false}) === 0, 'previous blocked by capability');
    check(evaluateThrow({dx: NaN, canNext: true}) === 0 && evaluateThrow() === 0, 'invalid throw returns 0');
}

{   // lerpPlayPolygons: endpoints, midpoint and clamping
    check(JSON.stringify(lerpPlayPolygons(0)) === JSON.stringify(PLAY_POLYGONS), 'morph 0 is play');
    check(JSON.stringify(lerpPlayPolygons(1)) === JSON.stringify(PAUSE_POLYGONS), 'morph 1 is pause');
    check(JSON.stringify(lerpPlayPolygons(-2)) === JSON.stringify(PLAY_POLYGONS), 'morph clamps below 0');
    check(JSON.stringify(lerpPlayPolygons(3)) === JSON.stringify(PAUSE_POLYGONS), 'morph clamps above 1');
    check(JSON.stringify(lerpPlayPolygons(NaN)) === JSON.stringify(PLAY_POLYGONS), 'morph NaN defaults to play');
    const mid = lerpPlayPolygons(0.5);
    check(near(mid[0][0][0], 7.5, 1e-9) && near(mid[1][1][0], 18, 1e-9), 'morph 0.5 midpoint');
}

{   // easeOutExpo: normalized endpoints, monotonicity and invalid inputs
    check(easeOutExpo(0) === 0 && easeOutExpo(-1) === 0 && easeOutExpo(NaN) === 0,
        'easeOutExpo returns 0 at <= 0 and NaN');
    check(easeOutExpo(1) === 1 && easeOutExpo(2) === 1, 'easeOutExpo returns 1 at >= 1');
    check(easeOutExpo(0.5) > 0.9 && easeOutExpo(0.5) < 1, 'easeOutExpo rises fast and stays bounded');
    let mono = true;
    for (let i = 0; i < 20; i++)
        mono &&= easeOutExpo(i / 20) <= easeOutExpo((i + 1) / 20);
    check(mono, 'easeOutExpo is monotonically increasing');
}

{   // trackTextSlide: stagger, directions, calm, scale and exact rest
    const s0 = trackTextSlide(0, 1, 1, false, 1);
    check(s0.opacity === 0 && near(s0.tx, 34, 1e-9) && near(s0.skewDeg, -10, 1e-9) &&
        near(s0.blurRadius, 10, 1e-9) && !s0.done, 'trackTextSlide holds at t=0 during delay');
    const delay1 = TEXT_SLIDE_DELAY_BASE_MS + TEXT_SLIDE_STAGGER_MS;
    const mid1 = trackTextSlide(delay1 + 120, 1, -1, false, 1);
    check(mid1.opacity > 0 && mid1.opacity < 255 && mid1.tx < 0 && mid1.skewDeg > 0 &&
        mid1.blurRadius > 0 && !mid1.done, 'trackTextSlide reverses cleanly for backward direction');
    const mid2 = trackTextSlide(delay1 + 120, 2, 1, false, 1);
    check(mid2.blurRadius > mid1.blurRadius && mid2.opacity < mid1.opacity,
        'later stagger index trails earlier index');
    const calm = trackTextSlide(delay1, 1, 1, true, 1);
    check(near(calm.tx, 34 * 0.45, 1e-9) && near(calm.skewDeg, -10 * 0.45, 1e-9) &&
        near(calm.blurRadius, 10 * 0.45, 1e-9), 'calm softens slide, skew and blur');
    const hiDpi = trackTextSlide(TEXT_SLIDE_DELAY_BASE_MS, 0, 1, false, 2);
    check(near(hiDpi.tx, 68, 1e-9) && near(hiDpi.blurRadius, 20, 1e-9) &&
        near(hiDpi.skewDeg, -10, 1e-9), 'scale scales offset and blur, not skew angle');
    const end = trackTextSlide(delay1 + TEXT_SLIDE_DURATION_MS, 1, 1, false, 1);
    check(end.opacity === 255 && end.tx === 0 && end.skewDeg === 0 &&
        end.blurRadius === 0 && end.done, 'trackTextSlide settles cleanly');
    const bad = trackTextSlide(NaN, NaN, 1, false, NaN);
    check(bad.done && bad.opacity === 255 && bad.tx === 0 && bad.blurRadius === 0,
        'trackTextSlide NaN settles cleanly');
}

{   // array damping keeps the top edge from overshooting while the bottom stays springy
    const s = new SpringRect();
    s.aim(748, 54, 68, 68);
    s.snap();
    s.aim(740, 42, 440, 380);
    let minTop = Infinity;
    let maxBottom = -Infinity;
    for (let i = 0; i < 120; i++) {
        s.step(1 / 60, [190, 260, 210, 150], [0.65, 0.99, 0.6, 0.6]);
        minTop = Math.min(minTop, s.pos[1]);
        maxBottom = Math.max(maxBottom, s.pos[1] + s.pos[3]);
    }
    check(minTop >= 42 - 1e-6, `top edge must not overshoot target y (got ${minTop})`);
    check(maxBottom > 422 + 2, `bottom edge keeps springy overshoot (got ${maxBottom})`);
}

{   // pourStream: drop, thinning pour, clean snap by 0.44 s, calm scaling and closing
    const d0 = pourStream(0.08, {opening: true});
    const d1 = pourStream(0.14, {opening: true});
    const d2 = pourStream(0.26, {opening: true});
    const d3 = pourStream(0.44, {opening: true});
    const d4 = pourStream(0.65, {opening: true});
    check(d0.stream > 0 && !d0.snapped, 'stream active during initial drop');
    check(d1.stream > d2.stream && d2.stream > 0 && !d2.snapped, 'stream thins monotonically after drop');
    check(d3.stream === 0 && d3.snapped, 'stream snaps cleanly at snapSeconds');
    check(d4.stream === 0 && d4.snapped, 'stream stays zero after snap');
    const cCalm = pourStream(0.22, {opening: true, calm: true});
    const cFull = pourStream(0.22, {opening: true, calm: false});
    check(cCalm.stream > 0 && cCalm.stream < cFull.stream, 'calm softens stream radius');
    check(pourStream(0.44, {opening: true, calm: true}).stream === 0, 'calm also snaps cleanly');
    check(pourStream(0.2, {opening: false}).stream === 0, 'closing produces no pour stream');
}

{   // needsFastPacing runs 60 fps for open, pouring, unsettled body, waves, or notch resize
    check(!needsFastPacing(), 'defaults to false when closed and settled');
    check(needsFastPacing({isOpen: true}), 'open card runs at 60 fps');
    check(needsFastPacing({pouring: true}), 'active pour/retract runs at 60 fps');
    check(needsFastPacing({bodySettled: false}), 'unsettled body runs at 60 fps');
    check(needsFastPacing({wavesActive: true}), 'active waves run at 60 fps');
    check(needsFastPacing({notchActive: true}), 'active closed notch resize runs at 60 fps');
    check(!needsFastPacing({
        isOpen: false, pouring: false, bodySettled: true, wavesActive: false, notchActive: false,
    }), 'settled closed notch returns to 30 fps');
}

{   // normalizeNotchRect prevents preferred-size flashes on margin-inset panels and keeps full-height inset
    const bx = normalizeNotchRect(
        {x: 794, y: 8, width: 333, height: 54},
        {panelY: 0, panelHeight: 56, marginTop: 8, marginBottom: 8, fullHeightInset: 2}
    );
    check(bx.y === 8 && bx.height === 40 && bx.width === 333,
        `clamps Bordeaux preferred-size 54 px flash to 40 px (got y=${bx.y}, h=${bx.height})`);
    const bx2x = normalizeNotchRect(
        {x: 1588, y: 0, width: 666, height: 108},
        {panelY: 0, panelHeight: 112, marginTop: 16, marginBottom: 16, fullHeightInset: 4}
    );
    check(bx2x.y === 16 && bx2x.height === 80,
        `clamps 2x scale panel flash cleanly (got y=${bx2x.y}, h=${bx2x.height})`);
    const adw = normalizeNotchRect(
        {x: 831, y: 0, width: 259, height: 32},
        {panelY: 0, panelHeight: 32, marginTop: 0, marginBottom: 0, fullHeightInset: 2}
    );
    check(adw.y === 2 && adw.height === 28,
        `applies 2 px inset on full-height panel (got y=${adw.y}, h=${adw.height})`);
    const secMon = normalizeNotchRect(
        {x: 2000, y: 100, width: 300, height: 54},
        {panelY: 100, panelHeight: 56, marginTop: 8, marginBottom: 8, fullHeightInset: 2}
    );
    check(secMon.y === 108 && secMon.height === 40,
        `respects non-zero panelY on secondary monitor (got y=${secMon.y}, h=${secMon.height})`);
    check(normalizeNotchRect(null) === null &&
        normalizeNotchRect({x: 0, y: 0, width: 0, height: 40}) === null,
    'ignores null and zero-width rects');
}

{   // shouldSkipDrop skips droplet seed only when body is already larger than dropSize
    check(!shouldSkipDrop(20, 20, 68), 'closed seed uses drop phase');
    check(!shouldSkipDrop(68, 68, 68), 'equal to dropSize still uses drop phase');
    check(shouldSkipDrop(160, 120, 68), 'reopening large closing body skips drop phase');
    check(shouldSkipDrop(100, 40, 68), 'wide closing body skips drop phase');
    check(shouldSkipDrop(40, 100, 68), 'tall closing body skips drop phase');
    check(!shouldSkipDrop(NaN, 100, 68) && !shouldSkipDrop(100, 100, 0),
        'invalid dimensions return false');
}

{   // SpringValue & FlightSpring carry velocity cleanly across reversals and settle smoothly
    const v1 = new SpringValue(10);
    const v2 = new SpringValue(10);
    v1.aim(50);
    v2.aim(50);
    v1.step(1 / 60, 240, 0.88);
    v1.step(1 / 60, 240, 0.88);
    v2.step(2 / 60, 240, 0.88);
    check(near(v1.pos, v2.pos, 1e-9) && near(v1.vel, v2.vel, 1e-9),
        'SpringValue step is independent of step size');

    const thumb = {x: 800, y: 12, width: 22, height: 22, radius: 11};
    const card = {x: 758, y: 74, width: 148, height: 148, radius: 16};
    const fs = new FlightSpring();
    fs.start(thumb);
    check(fs.current.x === thumb.x && fs.current.width === thumb.width, 'FlightSpring starts at source');
    const step1 = fs.step(1 / 60, card);
    check(Math.abs(step1.x - thumb.x) < 4 && Math.abs(step1.width - thumb.width) < 6,
        `first-frame step accelerates gradually without teleporting (dx=${thumb.x - step1.x}, dw=${step1.width - thumb.width})`);
    for (let i = 0; i < 8; i++)
        fs.step(1 / 60, card);
    const beforeRevX = fs.current.x;
    const beforeRevW = fs.current.width;
    const afterRev = fs.step(1 / 60, thumb);
    // Still moving slightly toward card or decelerating smoothly due to carried momentum
    check(Math.abs(afterRev.x - beforeRevX) < 10 && Math.abs(afterRev.width - beforeRevW) < 12,
        'mid-flight reversal carries momentum without discontinuous jump');
    for (let i = 0; i < 60; i++)
        fs.step(1 / 60, thumb, {stiffness: [520, 560, 580, 580], damping: 0.90, radiusStiffness: 540, radiusDamping: 0.90});
    check(fs.isSettled() && Math.abs(fs.current.x - thumb.x) < 0.5 &&
        Math.abs(fs.current.width - thumb.width) < 0.5 && Math.abs(fs.current.radius - thumb.radius) < 0.5,
    'FlightSpring settles within sub-pixel precision on reversed target');
}

{   // closeMergeFactor only engages while retracting near the notch and fades cleanly into seed
    check(closeMergeFactor(30, 32, 200, 20, false) === 0, 'zero when not closing');
    check(closeMergeFactor(30, 80, 200, 20, true) === 0, 'zero when far below notch');
    check(closeMergeFactor(30, 34, 20, 20, true) === 0, 'zero once body reaches seed size');
    const mid = closeMergeFactor(30, 38, 120, 20, true);
    const closer = closeMergeFactor(30, 31, 120, 20, true);
    check(mid > 0 && mid < 1 && closer > mid,
        `ramps smoothly as retracting body approaches notch (${mid.toFixed(3)} < ${closer.toFixed(3)})`);
    check(closeMergeFactor(NaN, 32, 120, 20, true) === 0, 'ignores invalid inputs');

    // Tuned open spring delivers 3-5% bottom overshoot with zero top overshoot and zero center drift
    const s = new SpringRect();
    s.aim(926, 54, 68, 68);
    s.snap();
    s.aim(740, 42, 440, 380);
    let minTop = Infinity;
    let maxBottom = -Infinity;
    let maxCenterDrift = 0;
    for (let i = 0; i < 90; i++) {
        s.step(1 / 60, [360, 460, 360, 300], [0.73, 0.99, 0.73, 0.72]);
        minTop = Math.min(minTop, s.pos[1]);
        maxBottom = Math.max(maxBottom, s.pos[1] + s.pos[3]);
        maxCenterDrift = Math.max(maxCenterDrift, Math.abs((s.pos[0] + s.pos[2] / 2) - 960));
    }
    const bottomOvershootPct = (maxBottom - 422) / 312 * 100;
    check(minTop >= 42 - 1e-6, `tuned open top edge never overshoots (minTop=${minTop})`);
    check(bottomOvershootPct >= 2.5 && bottomOvershootPct <= 5.5,
        `tuned open bottom overshoot sits around 3-5% (${bottomOvershootPct.toFixed(2)}%)`);
    check(maxCenterDrift < 1e-6,
        `tuned open keeps horizontal center symmetric (drift=${maxCenterDrift})`);
}

{   // guideFlightTarget keeps opening cover inside the expanding liquid body
    const raw = {x: 758, y: 58, width: 148, height: 148, radius: 14};
    const thumb = {x: 803, y: 5, width: 22, height: 22, radius: 11};
    const out = {x: 0, y: 0, width: 1, height: 1, radius: 0};

    // During early droplet pour (too narrow/short or not overlapping thumb X), stay at thumb
    check(guideFlightTarget(raw, thumb, {x: 926, y: 58, width: 68, height: 68}) === thumb,
        'guideFlightTarget holds at thumb when droplet does not overlap thumb');
    check(guideFlightTarget(raw, thumb, {x: 795, y: 30, width: 320, height: 50}) === thumb,
        'guideFlightTarget holds at thumb while pocket is shallower than minPocket');

    // Once liquid encloses rawTarget + padding, returns rawTarget unchanged
    check(guideFlightTarget(raw, thumb, {x: 740, y: 42, width: 440, height: 393}, out) === raw,
        'guideFlightTarget hands straight to rawTarget once enclosed');

    // Intermediate bloom steers inside liquid bounds, keeps aspect ratio, and writes in-place into out
    const mid = {x: 800, y: 44, width: 320, height: 269};
    const gLtr = guideFlightTarget(raw, thumb, mid, out);
    check(gLtr === out, 'guideFlightTarget reuses caller-provided out object without allocating');
    check(gLtr.x >= mid.x && gLtr.x + gLtr.width <= mid.x + mid.width &&
        gLtr.y >= thumb.y && gLtr.y + gLtr.height <= mid.y + mid.height &&
        Math.abs(gLtr.width - gLtr.height) < 1e-6,
    `guideFlightTarget fits intermediate LTR cover inside liquid (${gLtr.x},${gLtr.y},${gLtr.width}x${gLtr.height})`);

    // RTL symmetric layout
    const rawRtl = {x: 1014, y: 58, width: 148, height: 148, radius: 14};
    const thumbRtl = {x: 1095, y: 5, width: 22, height: 22, radius: 11};
    const outRtl = {x: 0, y: 0, width: 1, height: 1, radius: 0};
    const gRtl = guideFlightTarget(rawRtl, thumbRtl, mid, outRtl);
    check(gRtl.x >= mid.x && gRtl.x + gRtl.width <= mid.x + mid.width &&
        gRtl.y >= thumbRtl.y && gRtl.y + gRtl.height <= mid.y + mid.height &&
        Math.abs(gRtl.width - gRtl.height) < 1e-6,
    `guideFlightTarget fits intermediate RTL cover inside liquid (${gRtl.x},${gRtl.y},${gRtl.width}x${gRtl.height})`);

    // 2x HiDPI scaling invariance
    const scale2x = r => ({
        x: r.x * 2, y: r.y * 2, width: r.width * 2, height: r.height * 2,
        radius: (r.radius ?? 0) * 2,
    });
    const out2x = {x: 0, y: 0, width: 1, height: 1, radius: 0};
    const g2x = guideFlightTarget(scale2x(raw), scale2x(thumb), scale2x(mid), out2x);
    check(Math.abs(g2x.x - gLtr.x * 2) < 1e-6 && Math.abs(g2x.width - gLtr.width * 2) < 1e-6,
        'guideFlightTarget scales identically at 2x');

    // Graceful null/missing input fallback
    check(guideFlightTarget(raw, null, mid, out) === raw &&
        guideFlightTarget(raw, thumb, null, out) === raw,
    'guideFlightTarget returns rawTarget on null inputs');
}

finish('motionLogic');
