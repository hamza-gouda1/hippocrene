# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda

"""Computes frame timing, geometry jumps, velocity continuity, overshoot, and handoff metrics."""

import argparse
import json
import math
import pathlib
import sys


def percentile(vals, p):
    if not vals:
        return None
    s = sorted(vals)
    idx = (len(s) - 1) * p
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return s[lo]
    return s[lo] + (s[hi] - s[lo]) * (idx - lo)


def fmt(v, digits=2):
    if v is None:
        return "n/a"
    return f"{v:.{digits}f}"


def rect_center_x(r):
    if not r or r.get("x") is None or r.get("w") is None:
        return None
    return r["x"] + r["w"] * 0.5


def rect_bottom(r):
    if not r or r.get("y") is None or r.get("h") is None:
        return None
    return r["y"] + r["h"]


def max_channel_jumps(frames, getter, channels=("x", "y", "w", "h", "r")):
    best = {c: (0.0, None) for c in channels}
    prev = None
    for f in frames:
        cur = getter(f)
        if cur is None or prev is None:
            prev = cur
            continue
        for c in channels:
            a = prev.get(c)
            b = cur.get(c)
            if a is not None and b is not None:
                d = abs(b - a)
                if d > best[c][0]:
                    best[c] = (d, f.get("tMs"))
        prev = cur
    return best


def max_scalar_jump(frames, getter):
    best = 0.0
    best_t = None
    prev = None
    for f in frames:
        cur = getter(f)
        if cur is not None and prev is not None:
            d = abs(cur - prev)
            if d > best:
                best = d
                best_t = f.get("tMs")
        if cur is not None:
            prev = cur
    return best, best_t


def velocity_stats(frames, getter, event_times, channels=("x", "y", "w", "h")):
    pts = []
    for f in frames:
        r = getter(f)
        if r is not None:
            pts.append((f["tMs"], r))
    if len(pts) < 3:
        return {"maxDv": {}, "reversals": {}}

    final = pts[-1][1]
    max_dv = {}
    reversals = {}
    for c in channels:
        vels = []
        for i in range(1, len(pts)):
            t0, r0 = pts[i - 1]
            t1, r1 = pts[i]
            dt_s = (t1 - t0) / 1000.0
            v0 = r0.get(c)
            v1 = r1.get(c)
            if dt_s > 1e-4 and v0 is not None and v1 is not None:
                vels.append((t1, (v1 - v0) / dt_s, v1))
        best_dv = 0.0
        best_dv_t = None
        rev_list = []
        for i in range(1, len(vels)):
            t_prev, vp, _ = vels[i - 1]
            t_cur, vc, pos_cur = vels[i]
            dv = abs(vc - vp)
            if dv > best_dv:
                best_dv = dv
                best_dv_t = t_cur
            near_event = any(abs(t_cur - et) <= 35.0 or abs(t_prev - et) <= 35.0 for et in event_times)
            far_from_target = final.get(c) is not None and abs(pos_cur - final[c]) > 3.0
            if not near_event and far_from_target and vp * vc < -25.0:
                rev_list.append((t_cur, round(vp, 1), round(vc, 1), round(pos_cur, 2)))
        max_dv[c] = (best_dv, best_dv_t)
        reversals[c] = rev_list
    return {"maxDv": max_dv, "reversals": reversals}


def analyze_draw_dts(draw_times, t_start, t_end):
    times = [t for t in draw_times if t >= t_start - 1.0 and t <= t_end]
    dts = [times[i] - times[i - 1] for i in range(1, len(times)) if times[i] > times[i - 1]]
    if not dts:
        return {"count": len(times), "p50": None, "p95": None, "max": None, "drops": 0}
    return {
        "count": len(times),
        "p50": percentile(dts, 0.50),
        "p95": percentile(dts, 0.95),
        "max": max(dts),
        "drops": sum(1 for d in dts if d > 22.0),
    }


def detect_surface_key(frames):
    for f in frames:
        if "hp" in f and "bx" not in f:
            return "hp"
        if "bx" in f and "hp" in f:
            return "bx"
    return "hp"


def analyze_segment(name, seg, detail=False):
    lines = []
    checks = []
    def gate(label, ok, val_desc):
        checks.append((f"{name}: {label}", bool(ok), val_desc))

    frames = seg.get("frames", [])
    events = seg.get("events", [])
    draw_events = seg.get("drawEvents", {})
    if not frames:
        return [f"=== {name}: NO FRAMES ==="], [(f"{name}: frames", False, "0 frames")]

    t_first_ev = events[0]["tMs"] if events else 0.0
    t_end = frames[-1]["tMs"]
    ev_times = [e["tMs"] for e in events]
    primary_key = "hp" if name.startswith("bx-hp-") else detect_surface_key(frames)

    def surf(f):
        return f.get(primary_key) or {}

    # Identify active frames (after first mark and while surface or parts are active/moving)
    active_frames = [f for f in frames if f["tMs"] >= t_first_ev]
    painted_frames = [f for f in active_frames if f.get("painted")]
    stage_dts = [f["dtMs"] for f in active_frames[1:] if f.get("dtMs", 0) > 0]
    painted_dts = [
        painted_frames[i]["tMs"] - painted_frames[i - 1]["tMs"]
        for i in range(1, len(painted_frames))
    ]

    # Moving frames for the primary liquid surface
    moving_drivers = set()
    moving_fps = set()
    timer_30_while_moving = 0
    prev_body = None
    for f in active_frames:
        s = surf(f)
        b = s.get("drawnBody")
        moving = not s.get("settled", True)
        if b and prev_body:
            if any(abs((b.get(c) or 0) - (prev_body.get(c) or 0)) > 0.15 for c in ("x", "y", "w", "h")):
                moving = True
        if moving:
            moving_drivers.add(s.get("driver"))
            moving_fps.add(s.get("pacerFps"))
            if s.get("driver") == "timer" or (s.get("pacerFps") is not None and s.get("pacerFps") <= 31):
                timer_30_while_moving += 1
        prev_body = b

    lines.append(f"=== {name} (surface={primary_key}) ===")
    ev_str = ", ".join(f"{e['label']}@{fmt(e['tMs'], 1)}ms" for e in events)
    lines.append(f"  events: {ev_str or 'none'} | frames={len(frames)} painted={len(painted_frames)} span={fmt(t_end - t_first_ev, 1)}ms")
    lines.append(
        f"  stage_dt(ms): p50={fmt(percentile(stage_dts, 0.5))} p95={fmt(percentile(stage_dts, 0.95))} "
        f"max={fmt(max(stage_dts) if stage_dts else None)} drops(>22ms)={sum(1 for d in stage_dts if d > 22)}"
    )
    if painted_dts:
        lines.append(
            f"  paint_dt(ms): p50={fmt(percentile(painted_dts, 0.5))} p95={fmt(percentile(painted_dts, 0.95))} "
            f"max={fmt(max(painted_dts))} drops(>22ms)={sum(1 for d in painted_dts if d > 22)}"
        )

    for probe_name, dtimes in draw_events.items():
        if not dtimes:
            continue
        ds = analyze_draw_dts(dtimes, t_first_ev, t_end)
        lines.append(
            f"  draw_dt[{probe_name}]: draws={ds['count']} p50={fmt(ds['p50'])} p95={fmt(ds['p95'])} "
            f"max={fmt(ds['max'])} drops(>22ms)={ds['drops']}"
        )

    lines.append(
        f"  pacing_while_moving: drivers={sorted(str(x) for x in moving_drivers)} "
        f"pacerFps={sorted(x for x in moving_fps if x is not None)} "
        f"slow_30fps_frames={timer_30_while_moving}"
    )
    motion_segments = {
        "open", "close", "open-while-closing", "close-while-opening",
        "drawer-open", "drawer-close", "drawer-interrupt", "bx-hp-open", "bx-hp-close",
    }
    if name in motion_segments:
        gate("slow_30fps_frames == 0", timer_30_while_moving == 0, str(timer_30_while_moving))
    elif name in ("track-change-closed-playing", "track-change-closed-paused"):
        gate("slow_30fps_frames <= 1", timer_30_while_moving <= 1, str(timer_30_while_moving))

    # Actor-vs-Uniform mismatch
    alloc_mismatches = []
    for f in active_frames:
        s = surf(f)
        alloc = s.get("liquidAlloc") or s.get("alloc")
        usize = s.get("uSize")
        if alloc and usize and s.get("holderVis", True):
            dw = abs(alloc[0] - usize[0])
            dh = abs(alloc[1] - usize[1])
            if dw > 0.5 or dh > 0.5:
                alloc_mismatches.append((f["tMs"], dw, dh, alloc, usize, f.get("painted")))
    gate("alloc_vs_u_size_mismatch == 0", len(alloc_mismatches) == 0, f"{len(alloc_mismatches)} frames")
    if alloc_mismatches:
        max_m = max(alloc_mismatches, key=lambda x: max(x[1], x[2]))
        painted_m = sum(1 for x in alloc_mismatches if x[5])
        lines.append(
            f"  FLAG alloc_vs_u_size_mismatch: count={len(alloc_mismatches)} (painted={painted_m}) "
            f"max=({fmt(max_m[1])}, {fmt(max_m[2])})px at t={fmt(max_m[0], 1)}ms "
            f"alloc={max_m[3]} uSize={max_m[4]}"
        )
    else:
        lines.append("  alloc_vs_u_size_mismatch: 0 frames > 0.5px")

    # Geometry jumps
    bj = max_channel_jumps(active_frames, lambda f: surf(f).get("drawnBody"))
    nj = max_channel_jumps(active_frames, lambda f: surf(f).get("drawnNotch"))
    gate("notch_y_jump_max <= 0.5", nj["y"][0] <= 0.5, f"{fmt(nj['y'][0])}px")
    gate("notch_h_jump_max <= 0.5", nj["h"][0] <= 0.5, f"{fmt(nj['h'][0])}px")
    lines.append(
        "  max_jump[drawnBody]: " +
        " ".join(f"{c}={fmt(bj[c][0])}(@{fmt(bj[c][1], 0)})" for c in ("x", "y", "w", "h", "r"))
    )
    lines.append(
        "  max_jump[drawnNotch]: " +
        " ".join(f"{c}={fmt(nj[c][0])}(@{fmt(nj[c][1], 0)})" for c in ("x", "y", "w", "h", "r")) +
        f" | notch_y_jump_max={fmt(nj['y'][0])} notch_h_jump_max={fmt(nj['h'][0])}"
    )

    if any("title" in f for f in frames):
        twj, twt = max_scalar_jump(active_frames, lambda f: f.get("title", {}).get("w"))
        dwj, dwt = max_scalar_jump(active_frames, lambda f: f.get("card", {}).get("drawer", {}).get("h"))
        lines.append(f"  max_jump[title.w]={fmt(twj)}(@{fmt(twt, 0)})  max_jump[drawer.h]={fmt(dwj)}(@{fmt(dwt, 0)})")

    # Velocity continuity on drawnBody
    vs = velocity_stats(active_frames, lambda f: surf(f).get("drawnBody"), ev_times)
    if vs["maxDv"]:
        lines.append(
            "  max_dv[drawnBody](px/s): " +
            " ".join(f"{c}={fmt(vs['maxDv'][c][0], 0)}(@{fmt(vs['maxDv'][c][1], 0)})" for c in ("x", "y", "w", "h"))
        )
        revs = {c: v for c, v in vs["reversals"].items() if v}
        if revs:
            lines.append(f"  FLAG velocity_reversals[drawnBody]: { {c: len(v) for c, v in revs.items()} } sample={ {c: v[:3] for c, v in revs.items()} }")
        if name in ("open", "bx-hp-open"):
            end_x = next((surf(f).get("drawnBody", {}).get("x") for f in reversed(active_frames) if surf(f).get("drawnBody")), None)
            x_revs = vs["reversals"].get("x", [])
            pre_cross = [r for r in x_revs if end_x is None or r[3] > end_x]
            gate("no_pre_target_x_reversal", len(pre_cross) == 0 and len(x_revs) <= 1, f"pre={len(pre_cross)}, total={len(x_revs)}")

    # Layout-driven checks for Hippocrene card
    if any("card" in f for f in frames):
        no_alloc_open = [f["tMs"] for f in active_frames if f.get("card", {}).get("menuOpen") and not f.get("card", {}).get("hasAlloc")]
        if no_alloc_open:
            lines.append(f"  card_no_alloc_while_open: {len(no_alloc_open)} frames ({fmt(no_alloc_open[0], 1)}..{fmt(no_alloc_open[-1], 1)}ms)")
        cj = max_channel_jumps(active_frames, lambda f: f.get("card", {}).get("rect"), ("x", "y", "w", "h"))
        crj = max_channel_jumps(active_frames, lambda f: f.get("card", {}).get("coverRect"), ("x", "y", "w", "h"))
        if any(cj[c][0] > 0.5 for c in ("x", "y", "w", "h")) or any(crj[c][0] > 0.5 for c in ("x", "y", "w", "h")):
            lines.append(
                "  card_layout_jumps: rect=(" +
                ", ".join(f"{c}={fmt(cj[c][0])}" for c in ("x", "y", "w", "h")) +
                ") coverRect=(" +
                ", ".join(f"{c}={fmt(crj[c][0])}" for c in ("x", "y", "w", "h")) + ")"
            )
        if name in ("drawer-open", "drawer-close"):
            vis_diffs = [
                f["card"]["rect"]["h"] - f["card"]["drawer"]["h"]
                for f in active_frames
                if f.get("card", {}).get("rect") and f.get("card", {}).get("drawer") and
                f["card"]["drawer"].get("vis") and
                f["card"]["rect"].get("h") is not None and f["card"]["drawer"].get("h") is not None
            ]
            hidden_hs = [
                f["card"]["rect"]["h"]
                for f in active_frames
                if f.get("card", {}).get("rect") and f.get("card", {}).get("drawer") and
                not f["card"]["drawer"].get("vis") and
                f["card"]["rect"].get("h") is not None
            ]
            spacing_pop = 0.0
            if vis_diffs:
                base_h = vis_diffs[0]
                spacing_pop = max(abs(d - base_h) for d in vis_diffs)
                if hidden_hs:
                    spacing_pop = max(spacing_pop, *(abs(h - base_h) for h in hidden_hs))
            lines.append(f"  drawer_spacing_pop: {fmt(spacing_pop)}px")
            gate("drawer_spacing_pop <= 0.5", spacing_pop <= 0.5, f"{fmt(spacing_pop)}px")

    # Overshoot & settle time on drawnBody
    bodies = [(f["tMs"], surf(f).get("drawnBody")) for f in active_frames if surf(f).get("drawnBody")]
    if len(bodies) >= 2:
        start_b = bodies[0][1]
        end_b = bodies[-1][1]
        overshoots = {}
        for c in ("x", "y", "w", "h"):
            s0, s1 = start_b[c], end_b[c]
            travel = s1 - s0
            vals = [b[c] for _, b in bodies]
            if abs(travel) < 1.0:
                max_dev = max(abs(v - s1) for v in vals)
                overshoots[c] = (max_dev, None)
            elif travel > 0:
                ov = max(0.0, max(vals) - s1)
                overshoots[c] = (ov, 100.0 * ov / travel)
            else:
                ov = max(0.0, s1 - min(vals))
                overshoots[c] = (ov, 100.0 * ov / abs(travel))
        bottom_vals = [b["y"] + b["h"] for _, b in bodies]
        b0 = start_b["y"] + start_b["h"]
        b1 = end_b["y"] + end_b["h"]
        b_ov = max(0.0, (max(bottom_vals) - b1) if b1 >= b0 else (b1 - min(bottom_vals)))
        # Detect floor hit + rebound on close
        min_h = min(b["h"] for _, b in bodies)
        min_h_idx = next(i for i, (_, b) in enumerate(bodies) if b["h"] == min_h)
        rebound_h = max((b["h"] for _, b in bodies[min_h_idx:]), default=min_h) - min_h
        lines.append(
            "  overshoot[drawnBody]: " +
            " ".join(f"{c}={fmt(overshoots[c][0])}px" + (f"({fmt(overshoots[c][1], 1)}%)" if overshoots[c][1] is not None else "") for c in ("x", "y", "w", "h")) +
            f" bottom={fmt(b_ov)}px min_h={fmt(min_h)} rebound_h={fmt(rebound_h)}px"
        )
        if name in ("open", "bx-hp-open"):
            w_pct = overshoots["w"][1] or 0.0
            h_pct = overshoots["h"][1] or 0.0
            gate("w overshoot in [2.0%, 6.5%]", 2.0 <= w_pct <= 6.5, f"{fmt(w_pct, 1)}%")
            gate("h overshoot in [2.0%, 6.5%]", 2.0 <= h_pct <= 6.5, f"{fmt(h_pct, 1)}%")
            if name == "open":
                min_post_y_err = min(
                    ((surf(f).get("drawnBody") or {}).get("y", 9999) - f["card"]["rect"]["y"])
                    for f in active_frames
                    if f["tMs"] - t_first_ev >= 160 and surf(f).get("drawnBody") and f.get("card", {}).get("rect")
                )
                gate("no top overshoot after 160ms", min_post_y_err >= -0.5, f"{fmt(min_post_y_err)}px")
        if name in ("close", "bx-hp-close"):
            gate("close min_h >= 16.0", min_h >= 16.0, f"{fmt(min_h)}px")
            gate("close rebound_h <= 3.0", rebound_h <= 3.0, f"{fmt(rebound_h)}px")
        if name in ("drawer-open", "drawer-close"):
            dh_pct = overshoots["h"][1] or 0.0
            gate("drawer h overshoot <= 2.0%", dh_pct <= 2.0, f"{fmt(dh_pct, 1)}%")

        # Settle times relative to last mark event (or first if multiple unrelated)
        ref_t = events[-1]["tMs"] if name in ("open-while-closing", "close-while-opening", "drawer-interrupt") else t_first_ev
        settle_geom = None
        for i in range(len(bodies) - 1, -1, -1):
            t_b, b = bodies[i]
            if any(abs(b[c] - end_b[c]) > 1.0 for c in ("x", "y", "w", "h")):
                if i + 1 < len(bodies):
                    settle_geom = bodies[i + 1][0] - ref_t
                break
        else:
            settle_geom = 0.0
        settle_flag = next((f["tMs"] - ref_t for f in active_frames if f["tMs"] > ref_t + 20 and surf(f).get("settled")), None)
        idle_t = next((f["tMs"] - ref_t for f in active_frames if f["tMs"] > ref_t + 20 and surf(f).get("driver") == "idle"), None)
        lines.append(f"  settle_ms(from t={fmt(ref_t, 1)}): body<=1px={fmt(settle_geom, 1)} spring.settled={fmt(settle_flag, 1)} driver_idle={fmt(idle_t, 1)}")

    # Flight analysis
    if any(f.get("flight", {}).get("active") for f in active_frames):
        fl_frames = [f for f in active_frames if f.get("flight", {}).get("active") and f.get("flight", {}).get("rect")]
        fl_pending = [f for f in active_frames if f.get("flight", {}).get("pending")]
        fl_frozen = [f for f in fl_frames if not f.get("flight", {}).get("timelinePlaying")]
        fj = max_channel_jumps(fl_frames, lambda f: f["flight"]["rect"])
        fvs = velocity_stats(fl_frames, lambda f: f["flight"]["rect"], ev_times)
        double_cover = 0
        for f in fl_frames:
            th_op = f.get("thumb", {}).get("opacity")
            co_op = f.get("card", {}).get("coverOpacity")
            if f.get("card", {}).get("menuOpen") and co_op and co_op > 0:
                double_cover += 1
            if not f.get("card", {}).get("menuOpen") and th_op and th_op > 0:
                double_cover += 1
        # Frame-1 jump of flight
        f1_jump = None
        if len(fl_frames) >= 2:
            r0 = fl_frames[0]["flight"]["rect"]
            r1 = fl_frames[1]["flight"]["rect"]
            rlast = fl_frames[-1]["flight"]["rect"]
            total_dy = abs(rlast["y"] - r0["y"])
            dy1 = abs(r1["y"] - r0["y"])
            pct1 = (100.0 * dy1 / total_dy) if total_dy > 1 else 0.0
            f1_jump = f"dy={fmt(dy1)}px({fmt(pct1, 1)}%) dw={fmt(abs(r1['w'] - r0['w']))}px dt={fmt(fl_frames[1]['tMs'] - fl_frames[0]['tMs'], 1)}ms"
        fl_end_t = next((f["tMs"] for f in active_frames if f["tMs"] > fl_frames[0]["tMs"] and not f.get("flight", {}).get("active")), None)
        lines.append(
            f"  flight: active_frames={len(fl_frames)} pending_frames={len(fl_pending)} frozen_frames={len(fl_frozen)} "
            f"double_cover_frames={double_cover} end_t={fmt(fl_end_t, 1)}ms frame1_jump=[{f1_jump}]"
        )
        gate("flight frozen_frames == 0", len(fl_frozen) == 0, str(len(fl_frozen)))
        gate("flight double_cover_frames == 0", double_cover == 0, str(double_cover))
        if len(fl_frames) >= 2:
            dy1_val = abs(fl_frames[1]["flight"]["rect"]["y"] - fl_frames[0]["flight"]["rect"]["y"])
            gate("flight frame1_dy <= 15.0", dy1_val <= 15.0, f"{fmt(dy1_val)}px")
        lines.append(
            "  max_jump[flight.rect]: " +
            " ".join(f"{c}={fmt(fj[c][0])}(@{fmt(fj[c][1], 0)})" for c in ("x", "y", "w", "h", "r"))
        )
        # Protrusion outside drawnBody and outside drawnNotch U drawnBody
        def outside_rect(px, py, r):
            return max(0.0, r["x"] - px, px - (r["x"] + r["w"]), r["y"] - py, py - (r["y"] + r["h"]))

        max_protrude = 0.0
        protrude_t = None
        max_outside_liquid = 0.0
        outside_liquid_t = None
        for f in fl_frames:
            fr = f["flight"]["rect"]
            db = surf(f).get("drawnBody")
            dn = surf(f).get("drawnNotch")
            if fr and db:
                p = max(
                    0.0,
                    db["x"] - fr["x"],
                    (fr["x"] + fr["w"]) - (db["x"] + db["w"]),
                    db["y"] - fr["y"],
                    (fr["y"] + fr["h"]) - (db["y"] + db["h"]),
                )
                if p > max_protrude:
                    max_protrude = p
                    protrude_t = f["tMs"]
                corners = (
                    (fr["x"], fr["y"]),
                    (fr["x"] + fr["w"], fr["y"]),
                    (fr["x"], fr["y"] + fr["h"]),
                    (fr["x"] + fr["w"], fr["y"] + fr["h"]),
                )
                for cx, cy in corners:
                    d_body = outside_rect(cx, cy, db)
                    d_liq = min(d_body, outside_rect(cx, cy, dn)) if dn else d_body
                    if d_liq > max_outside_liquid:
                        max_outside_liquid = d_liq
                        outside_liquid_t = f["tMs"]
        lines.append(
            f"  flight_outside_liquid_max: {fmt(max_outside_liquid)}px at t={fmt(outside_liquid_t, 1)}ms "
            f"(flight_outside_drawnBody_max: {fmt(max_protrude)}px at t={fmt(protrude_t, 1)}ms)"
        )
        gate("flight_outside_liquid_max <= 12.0", max_outside_liquid <= 12.0, f"{fmt(max_outside_liquid)}px")
        if fvs["reversals"] and any(fvs["reversals"].values()):
            lines.append(f"  flight_reversals: { {c: len(v) for c, v in fvs['reversals'].items() if v} }")

    # Part coordination on open
    if name in ("open", "bx-open"):
        if name == "open":
            for probe_ms in (100.0, 140.0, 240.0):
                fr = min(active_frames, key=lambda f: abs(f["tMs"] - (t_first_ev + probe_ms)))
                db = surf(fr).get("drawnBody")
                fl = fr.get("flight", {}).get("rect")
                ent = fr.get("card", {}).get("entrance") or []
                ent0 = ent[0]["opacity"] if ent else None
                h_pct = None
                if db and len(bodies) >= 2:
                    h0, h1 = bodies[0][1]["h"], bodies[-1][1]["h"]
                    if abs(h1 - h0) > 1:
                        h_pct = 100.0 * (db["h"] - h0) / (h1 - h0)
                lines.append(
                    f"  sync@{probe_ms:.0f}ms (t={fmt(fr['tMs'], 1)}): liq_h={fmt(db['h'] if db else None)}({fmt(h_pct, 1)}%) "
                    f"flight_y={fmt(fl['y'] if fl else None)} ent0_op={ent0} stream={fmt(surf(fr).get('stream'), 3)}"
                )
            # Entrance settle & center drift
            ent_settle = next(
                (f["tMs"] - t_first_ev for f in active_frames
                 if f["tMs"] > t_first_ev + 50 and f.get("card", {}).get("entrance") and
                 all(e["opacity"] == 255 for e in f["card"]["entrance"])),
                None,
            )
            lines.append(f"  entrance_all_255_ms={fmt(ent_settle, 1)}")
        else:
            ent_settle = next(
                (f["tMs"] - t_first_ev for f in active_frames
                 if f["tMs"] > t_first_ev + 30 and (surf(f).get("menuBinOpacity") or 0) == 255),
                None,
            )
            lines.append(f"  bx_menu_bin_255_ms={fmt(ent_settle, 1)}")

    # Horizontal center drift (drawnBody vs card)
    if primary_key == "hp" and any(f.get("card", {}).get("rect") and surf(f).get("drawnBody") for f in active_frames):
        cx_drifts = []
        for f in active_frames:
            if not f.get("card", {}).get("menuOpen"):
                continue
            cr = f.get("card", {}).get("rect")
            db = surf(f).get("drawnBody")
            if cr and db:
                cx_drifts.append((abs(rect_center_x(db) - rect_center_x(cr)), f["tMs"], rect_center_x(db), rect_center_x(cr)))
        if cx_drifts:
            m = max(cx_drifts, key=lambda x: x[0])
            lines.append(f"  max_center_drift|drawnBody_cx - card_cx|: {fmt(m[0])}px at t={fmt(m[1], 1)}ms (body={fmt(m[2])} card={fmt(m[3])})")
            if name == "open":
                gate("open max_center_drift <= 2.0", m[0] <= 2.0, f"{fmt(m[0])}px")

    # Drawer bottom drift
    if name.startswith("drawer-"):
        b_drifts = []
        for f in active_frames:
            cr = f.get("card", {}).get("rect")
            db = surf(f).get("drawnBody")
            if cr and db:
                b_drifts.append((abs(rect_bottom(db) - rect_bottom(cr)), f["tMs"], rect_bottom(db), rect_bottom(cr)))
        if b_drifts:
            m = max(b_drifts, key=lambda x: x[0])
            lines.append(f"  max_bottom_drift|drawnBody_bot - card_bot|: {fmt(m[0])}px at t={fmt(m[1], 1)}ms (body={fmt(m[2])} card={fmt(m[3])})")

    # Track change metrics
    if name.startswith("track-change"):
        anchor_lags = []
        for f in active_frames:
            a = surf(f).get("anchor")
            dn = surf(f).get("drawnNotch")
            if a and dn:
                anchor_lags.append((abs(a["w"] - dn["w"]), f["tMs"], a["w"], dn["w"]))
        if anchor_lags:
            m = max(anchor_lags, key=lambda x: x[0])
            lag_gt1 = sum(1 for x in anchor_lags if x[0] > 1.0)
            lines.append(f"  notch_vs_anchor_width_lag: max={fmt(m[0])}px at t={fmt(m[1], 1)}ms (anchor={fmt(m[2])} drawn={fmt(m[3])}) frames>1px={lag_gt1}")
        tw_end = next(
            (f["tMs"] - t_first_ev for f in reversed(active_frames)
             if abs((f.get("title", {}).get("w") or 0) - (active_frames[-1].get("title", {}).get("w") or 0)) > 0.5),
            0.0,
        )
        lines.append(f"  title.w_settle_approx_ms={fmt(tw_end, 1)}")
        ts_frames = [f for f in active_frames if f.get("card", {}).get("textSlide")]
        if ts_frames:
            lines.append(f"  textSlide_frames={len(ts_frames)} span={fmt(ts_frames[0]['tMs'] - t_first_ev, 1)}..{fmt(ts_frames[-1]['tMs'] - t_first_ev, 1)}ms")

    # Interruption diagnostics
    if name in ("open-while-closing", "close-while-opening", "drawer-interrupt") and len(events) >= 2:
        t_int = events[1]["tMs"]
        before = [f for f in active_frames if f["tMs"] <= t_int]
        after = [f for f in active_frames if f["tMs"] > t_int]
        if before and after:
            b_last = before[-1]
            a_first = after[0]
            lines.append(
                f"  interrupt@{fmt(t_int, 1)}ms: before_vel={surf(b_last).get('springVel')} "
                f"after_vel={surf(a_first).get('springVel')} "
                f"before_h={fmt((surf(b_last).get('drawnBody') or {}).get('h'))} "
                f"after_h={fmt((surf(a_first).get('drawnBody') or {}).get('h'))}"
            )
        if name == "open-while-closing":
            # Check if drawnBody moves DOWN or shrinks during initial DROP_SECONDS after reopen
            after_b = [(f["tMs"] - t_int, surf(f).get("drawnBody"), surf(f).get("stream")) for f in after if surf(f).get("drawnBody")]
            if after_b:
                h_at_reopen = after_b[0][1]["h"]
                min_after = min(after_b[:15], key=lambda x: x[1]["h"])
                yank_delta = min_after[1]["h"] - h_at_reopen
                stream_peak = max(x[2] or 0 for x in after_b[:20])
                lines.append(
                    f"  reopen_yank_check: h_at_reopen={fmt(h_at_reopen)} min_h_within_250ms={fmt(min_after[1]['h'])} "
                    f"(delta={fmt(yank_delta)}px at +{fmt(min_after[0], 1)}ms) "
                    f"stream_max={fmt(stream_peak, 3)}"
                )
                gate("reopen stream_max == 0", stream_peak == 0.0, fmt(stream_peak, 3))
                gate("reopen yank_delta >= -20.0", yank_delta >= -20.0, f"{fmt(yank_delta)}px")
                gate("reopen min_h >= 55.0", min_after[1]["h"] >= 55.0, f"{fmt(min_after[1]['h'])}px")

    # Handoff diagnostics (join, leave, bx-yield-*)
    if name in ("join", "leave") or name.startswith("bx-yield"):
        has_bx = "bx" in frames[0]
        gap_frames = []
        double_frames = []
        capsule_flash = []
        stale_hp = []
        for f in active_frames:
            cb = f.get("centerBox") or (f.get("hp") or {}).get("anchor")
            hp = f.get("hp") or {}
            hp_vis = hp.get("holderVis", False)
            hp_dn = hp.get("drawnNotch")
            hp_valid = bool(hp_vis and hp_dn and hp_dn.get("w", 0) > 2)
            if hp_vis and cb and hp_dn and abs(cb["w"] - hp_dn["w"]) > 2.0:
                stale_hp.append((f["tMs"], cb["w"], hp_dn["w"], hp.get("uSize"), hp.get("liquidAlloc")))
            if has_bx:
                bx = f.get("bx") or {}
                bx_vis = bx.get("holderVis", False)
                bx_dn = bx.get("drawnNotch")
                bx_valid = bool(bx_vis and bx_dn and bx_dn.get("w", 0) > 2)
                bg_alpha = f.get("centerBgAlpha")
                if bg_alpha is not None and bg_alpha > 0:
                    capsule_flash.append((f["tMs"], bg_alpha, f.get("centerClasses")))
                if bx_vis and hp_vis:
                    double_frames.append((f["tMs"], bx_dn["w"] if bx_dn else None, hp_dn["w"] if hp_dn else None))
                if not bx_valid and not hp_valid and (bg_alpha is None or bg_alpha == 0):
                    gap_frames.append((f["tMs"], bx_vis, hp_vis, cb["w"] if cb else None, hp_dn["w"] if hp_dn else None))
        lines.append(
            f"  handoff: gap_frames={len(gap_frames)} double_draw_frames={len(double_frames)} "
            f"capsule_flash_frames={len(capsule_flash)} stale_hp_notch_frames={len(stale_hp)}"
        )
        gate("handoff gap_frames == 0", len(gap_frames) == 0, str(len(gap_frames)))
        gate("handoff double_draw_frames == 0", len(double_frames) == 0, str(len(double_frames)))
        gate("handoff capsule_flash_frames == 0", len(capsule_flash) == 0, str(len(capsule_flash)))
        if stale_hp:
            lines.append(f"    stale_hp sample: {stale_hp[:5]}")
        if gap_frames:
            lines.append(f"    gap sample: {gap_frames[:5]}")
        if double_frames:
            lines.append(f"    double sample: {double_frames[:5]}")
        if capsule_flash:
            lines.append(f"    capsule_flash sample: {capsule_flash[:5]}")

        if detail:
            lines.append("  handoff_window:")
            # Show frames where state transitions happen
            prev_sig = None
            shown = 0
            for f in frames:
                cb = f.get("centerBox") or (f.get("hp") or {}).get("anchor")
                hp = f.get("hp") or {}
                bx = f.get("bx") or {}
                sig = (
                    hp.get("holderVis"),
                    hp.get("buttonVis"),
                    bx.get("holderVis") if has_bx else None,
                    bx.get("hippocreneJoined") if has_bx else None,
                    f.get("centerBgAlpha") if has_bx else None,
                    round((hp.get("drawnNotch") or {}).get("w") or -1, 1),
                    round((cb or {}).get("w") or -1, 1),
                )
                if sig != prev_sig or (t_first_ev <= f["tMs"] <= t_first_ev + 350 and shown < 35):
                    shown += 1
                    hp_w = (hp.get("drawnNotch") or {}).get("w")
                    bx_w = (bx.get("drawnNotch") or {}).get("w") if has_bx else None
                    lines.append(
                        f"    t={fmt(f['tMs'], 1)} dt={fmt(f['dtMs'], 1)} p={int(bool(f.get('painted')))} "
                        f"cbW={fmt((cb or {}).get('w'))} bgA={f.get('centerBgAlpha')} "
                        f"bxVis={bx.get('holderVis')} bxW={fmt(bx_w)} "
                        f"hpVis={hp.get('holderVis')} hpBtn={hp.get('buttonVis')} hpW={fmt(hp_w)} "
                        f"alloc={hp.get('liquidAlloc')} uSize={hp.get('uSize')}"
                    )
                    prev_sig = sig

    if name == "bx-qs-redirect":
        states = []
        prev = None
        for f in frames:
            st = (f.get("panelRedirect"), f.get("hp", {}).get("holderVis"), f.get("bx", {}).get("fallbackSlabs"))
            if st != prev:
                states.append((f["tMs"], *st))
                prev = st
        lines.append(f"  panel_offscreen_redirect transitions: {states}")

    return lines, checks


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("traces", nargs="+", help="Path(s) to trace.json")
    ap.add_argument("--detail", action="store_true", help="Print detailed transition windows")
    ap.add_argument("--check", action="store_true", help="Fail if any deterministic smoothness threshold is violated")
    args = ap.parse_args()

    out_lines = []
    all_checks = []
    for path_str in args.traces:
        p = pathlib.Path(path_str)
        data = json.loads(p.read_text(encoding="utf-8"))
        out_lines.append("############################################################")
        out_lines.append(f"TRACE: {p}")
        out_lines.append("############################################################")
        for seg_name, seg in data.get("segments", {}).items():
            seg_lines, seg_checks = analyze_segment(seg_name, seg, detail=args.detail)
            out_lines.extend(seg_lines)
            out_lines.append("")
            all_checks.extend(seg_checks)

    if args.check:
        failures = [c for c in all_checks if not c[1]]
        if failures:
            for label, _ok, val in failures:
                print(f"FAIL {label}: got {val}", file=sys.stderr)
            print(f"FAIL: {len(failures)}/{len(all_checks)} checks failed", file=sys.stderr)
            return 1
        print(f"PASS: {len(all_checks)}/{len(all_checks)} checks passed")
        return 0

    print("\n".join(out_lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
