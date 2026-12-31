// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda
//
// The liquid: the notch and the card are one signed distance field, joined with
// a smooth minimum, so they can stretch, pinch apart and merge like a drop.

import {WAVE_COUNT} from './motionLogic.js';

/**
 * Brightest relative luminance allowed behind text. #dfe2e8, the dimmest text
 * on the card, needs a background below 0.129 for a 4.5:1 contrast ratio. The
 * gap covers the 2.2 gamma used here in place of the exact sRGB curve, and
 * rounding to 8 bits.
 */
export const TEXT_LUMINANCE_CAP = 0.118;

/** Dimmest relative luminance allowed behind dark text in Morning/light mode. */
export const TEXT_LUMINANCE_FLOOR = 0.76;

/** Distance from the liquid's edge, in pixels, where the limit is fully on. */
export const TEXT_INSET = 7;

const NOISE = `float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
               mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
`;

const WAVE_UNIFORMS = Array.from({length: WAVE_COUNT}, (_, i) =>
    `uniform float u_w${i}x, u_w${i}y, u_w${i}z, u_w${i}w;`).join('\n');

const APPLY_WAVES = Array.from({length: WAVE_COUNT}, (_, i) =>
    `ring += apply_wave(vec4(u_w${i}x, u_w${i}y, u_w${i}z, u_w${i}w), p, push);`).join('\n');

const COMMON_DECLARATIONS = `
uniform float u_size_x, u_size_y;
uniform float u_reach;
uniform float u_time;
uniform float u_motion;
uniform float u_stream;
uniform float u_merge;
uniform float u_gain;
uniform float u_opacity;
uniform float u_energy_x, u_energy_y, u_energy_z;
uniform float u_primary_r, u_primary_g, u_primary_b;
uniform float u_deep_r, u_deep_g, u_deep_b;
uniform float u_accent_r, u_accent_g, u_accent_b;
uniform float u_notch_x, u_notch_y, u_notch_w, u_notch_h;
uniform float u_body_x, u_body_y, u_body_w, u_body_h;
${WAVE_UNIFORMS}

${NOISE}
float cloud(vec2 p) {
    return noise(p) * 0.55 + noise(p * 2.1 + 3.7) * 0.3 + noise(p * 4.3 + 9.1) * 0.15;
}

float rounded_box(vec2 p, vec4 rect, float radius) {
    vec2 half_size = rect.zw * 0.5;
    vec2 q = abs(p - rect.xy - half_size) - half_size + radius;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
}

float smooth_min(float a, float b, float k) {
    float sk = max(k, 1e-4);
    float h = max(sk - abs(a - b), 0.0) / sk;
    return min(a, b) - h * h * sk * 0.25;
}

float liquid(vec2 p) {
    vec4 u_notch = vec4(u_notch_x, u_notch_y, u_notch_w, u_notch_h);
    vec4 u_body = vec4(u_body_x, u_body_y, u_body_w, u_body_h);
    float notch = rounded_box(p, u_notch, u_notch.w * 0.5);
    float body = rounded_box(p, u_body, min(30.0, min(u_body.z, u_body.w) * 0.5));
    float top_guard = smoothstep(u_body.y, u_body.y + 28.0, p.y);
    body += sin(p.x * 0.023 + u_time * 2.3) * cos(p.y * 0.02 - u_time * 1.7) *
        (1.8 * u_energy_x + 7.5 * u_motion) * top_guard;
    // smooth_min clamps k, so at u_merge = 0 this is min() to within 1e-4 px.
    // One path keeps the compiled shader as small as before the merge.
    float base = smooth_min(notch, body, 14.0 * u_merge);
    if (u_stream > 0.001) {
        float cx = u_notch.x + u_notch.z * 0.5;
        float top_y = u_notch.y + u_notch.w * 0.5;
        float bot_y = max(top_y + 2.0, u_body.y + 18.0);
        float span = max(bot_y - top_y, 1.0);
        float t = clamp((p.y - top_y) / span, 0.0, 1.0);
        float pinch = 1.0 - 0.56 * sin(3.14159265 * t);
        float radius = 12.0 * u_stream * pinch;
        float neck = length(vec2(p.x - cx, p.y - clamp(p.y, top_y, bot_y))) - radius;
        neck += (1.0 - smoothstep(0.18, 0.72, u_stream)) * 6.5 * sin(3.14159265 * t);
        return smooth_min(base, neck, 9.0 * u_stream);
    }
    return base;
}

vec3 flow(vec2 p) {
    vec2 q = p / 230.0;
    float t = u_time * 0.16;
    vec2 warp = vec2(cloud(q + t), cloud(q * 1.1 - t + 5.2));
    float light = cloud(q + 2.1 * warp + vec2(0.0, u_energy_x * 0.12));
    float vein = cloud(q * 1.4 - 1.7 * warp + 9.0);
    vec3 u_deep = vec3(u_deep_r, u_deep_g, u_deep_b);
    vec3 u_accent = vec3(u_accent_r, u_accent_g, u_accent_b);
    vec3 u_primary = vec3(u_primary_r, u_primary_g, u_primary_b);
    vec3 colour = mix(u_deep, u_accent * 0.85, smoothstep(0.5, 0.66, vein));
    colour = mix(colour, u_primary, smoothstep(0.56, 0.74, light) * 0.7);
    colour = max(mix(vec3(dot(colour, vec3(0.333))), colour, 1.5), 0.0);
    return colour * (0.25 + 1.25 * light * light);
}

float apply_wave(vec4 wave, vec2 p, inout vec2 push) {
    if (wave.w <= 0.0)
        return 0.0;
    vec2 away = p - wave.xy;
    float reach = length(away);
    float band = exp(-abs(reach - wave.z * 560.0) / 24.0) *
        exp(-wave.z * 2.4) * wave.w;
    push += away / (reach + 1.0) * band * 52.0;
    return band;
}

// Dividing by the largest channel keeps the hue, while clamping each channel
// would turn bright colours grey.
vec3 fit(vec3 colour) {
    vec3 positive = max(colour, 0.0);
    return positive / max(1.0, max(positive.r, max(positive.g, positive.b)));
}
`;

export const DECLARATIONS = `${COMMON_DECLARATIONS}
vec3 limit_luminance(vec3 safe, float cap) {
    float luminance = dot(pow(safe, vec3(2.2)), vec3(0.2126, 0.7152, 0.0722));
    return luminance > cap ? safe * pow(cap / luminance, 1.0 / 2.2) : safe;
}
`;

export const LIGHT_DECLARATIONS = `${COMMON_DECLARATIONS}
vec3 limit_luminance_min(vec3 safe, float floor_lum) {
    vec3 lin = pow(max(safe, vec3(0.0)), vec3(2.2));
    float luminance = dot(lin, vec3(0.2126, 0.7152, 0.0722));
    if (luminance >= floor_lum)
        return safe;
    float t = clamp((floor_lum - luminance) / max(1.0 - luminance, 1e-4), 0.0, 1.0);
    return pow(clamp(mix(lin, vec3(1.0), t), 0.0, 1.0), vec3(1.0 / 2.2));
}
`;

export const FRAGMENT = `
vec2 u_size = vec2(u_size_x, u_size_y);
vec2 p = cogl_tex_coord_in[0].xy * u_size;
vec3 u_primary = vec3(u_primary_r, u_primary_g, u_primary_b);
vec3 u_deep = vec3(u_deep_r, u_deep_g, u_deep_b);
vec3 u_accent = vec3(u_accent_r, u_accent_g, u_accent_b);
vec2 push = vec2(0.0);
float ring = 0.0;
${APPLY_WAVES}

float gap_mask = mix(0.25, 1.0, smoothstep(u_body_y - 6.0, u_body_y + 4.0, p.y));
float d0 = liquid(p);
// Keep derivatives in uniform control flow and orient with p's screen-space
// axes so lighting matches regardless of FBO Y-orientation.
vec2 normal = normalize(vec2(dFdx(d0), dFdy(d0)) * vec2(dFdx(p.x), dFdy(p.y)) + 1e-4);
float d = d0 - ring * 8.0 * gap_mask;
if (d > u_reach) {
    cogl_color_out = vec4(0.0);
} else {
    float depth = min(d, 0.0);
    float edge = exp(depth / 8.0);
    vec3 body = flow(p - push - normal * edge * 46.0) * (0.62 + 0.38 * u_gain);
    vec3 colour = vec3(0.055, 0.064, 0.085) + body * mix(0.4, 0.62, exp(depth / 22.0));
    float key = pow(max(dot(normal, vec2(-0.552, -0.833)), 0.0), 2.0);
    float fill = pow(max(dot(normal, vec2(0.6, 0.8)), 0.0), 3.0);
    colour += edge * (key * 0.6 * mix(vec3(1.0), u_primary, 0.45) +
                      fill * 0.4 * u_accent + 0.05);
    colour += ring * 0.5 * u_primary;
    colour = fit(colour);
    colour = mix(colour, limit_luminance(colour, ${TEXT_LUMINANCE_CAP.toFixed(4)}),
                 smoothstep(-2.0, -${TEXT_INSET.toFixed(1)}, d));

    float cover = smoothstep(0.8, -0.8, d);
    // Both reach exactly zero at u_reach, inside the buffer, so the aura
    // follows the liquid's shape instead of stopping at a rectangle.
    float glow = exp(-max(d, 0.0) / 20.0) * (0.1 + 0.32 * u_energy_x) * u_gain *
        (1.0 - smoothstep(u_reach * 0.45, u_reach, d));
    vec2 sp = p - vec2(0.0, 14.0);
    vec4 u_notch = vec4(u_notch_x, u_notch_y, u_notch_w, u_notch_h);
    vec4 u_body = vec4(u_body_x, u_body_y, u_body_w, u_body_h);
    float lift = min(rounded_box(sp, u_notch, u_notch.w * 0.5),
                     rounded_box(sp, u_body, min(30.0, min(u_body.z, u_body.w) * 0.5)));
    float shade = exp(-max(lift, 0.0) / 22.0) * 0.42 *
        (1.0 - smoothstep(u_reach * 0.45, u_reach, lift));
    // Fade out before the buffer ends, or the glow would stop at a hard line.
    vec2 rim = min(p, u_size - p);
    float inside = smoothstep(0.0, 10.0, min(rim.x, rim.y + 10.0 * step(p.y, u_size.y * 0.5)));
    vec3 halo = mix(u_deep, u_primary, 0.35) * glow;
    cogl_color_out = vec4(colour * cover + halo * (1.0 - cover),
                          cover + (1.0 - cover) * max(glow * 0.5, shade));
    cogl_color_out *= mix(inside, 1.0, cover) * u_opacity;
}
`;

export const LIGHT_FRAGMENT = `
vec2 u_size = vec2(u_size_x, u_size_y);
vec2 p = cogl_tex_coord_in[0].xy * u_size;
vec3 u_deep = vec3(u_deep_r, u_deep_g, u_deep_b);
vec3 u_accent = vec3(u_accent_r, u_accent_g, u_accent_b);
vec2 push = vec2(0.0);
float ring = 0.0;
${APPLY_WAVES}

float gap_mask = mix(0.25, 1.0, smoothstep(u_body_y - 6.0, u_body_y + 4.0, p.y));
float d0 = liquid(p);
// Keep derivatives in uniform control flow and orient with p's screen-space
// axes so lighting matches regardless of FBO Y-orientation.
vec2 normal = normalize(vec2(dFdx(d0), dFdy(d0)) * vec2(dFdx(p.x), dFdy(p.y)) + 1e-4);
float d = d0 - ring * 8.0 * gap_mask;
if (d > u_reach) {
    cogl_color_out = vec4(0.0);
} else {
    float depth = min(d, 0.0);
    float edge = exp(depth / 8.0);
    vec3 body = flow(p - push - normal * edge * 46.0) * (0.62 + 0.38 * u_gain);
    float key = pow(max(dot(normal, vec2(-0.552, -0.833)), 0.0), 2.0);
    float fill = pow(max(dot(normal, vec2(0.6, 0.8)), 0.0), 3.0);
    vec3 base_light = vec3(0.952, 0.932, 0.905);
    vec3 tint = mix(u_deep, u_accent, 0.35);
    float tint_mix = (0.13 + 0.15 * exp(depth / 22.0)) * (0.72 + 0.28 * u_gain);
    vec3 colour = mix(base_light, tint, tint_mix) + body * 0.08;
    colour = mix(colour, mix(vec3(0.56, 0.49, 0.45), u_deep * 0.72, 0.45),
                 edge * (0.20 + fill * 0.22));
    colour += edge * (key * 0.34 + 0.03);
    colour = mix(colour, u_deep * 0.80, clamp(ring * 0.32, 0.0, 0.36));
    colour = fit(colour);
    colour = mix(colour, limit_luminance_min(colour, ${TEXT_LUMINANCE_FLOOR.toFixed(4)}),
                 smoothstep(-2.0, -${TEXT_INSET.toFixed(1)}, d));

    float cover = smoothstep(0.8, -0.8, d);
    float glow = exp(-max(d, 0.0) / 20.0) * (0.1 + 0.32 * u_energy_x) * u_gain *
        (1.0 - smoothstep(u_reach * 0.45, u_reach, d));
    vec2 sp = p - vec2(0.0, 14.0);
    vec4 u_notch = vec4(u_notch_x, u_notch_y, u_notch_w, u_notch_h);
    vec4 u_body = vec4(u_body_x, u_body_y, u_body_w, u_body_h);
    float lift = min(rounded_box(sp, u_notch, u_notch.w * 0.5),
                     rounded_box(sp, u_body, min(30.0, min(u_body.z, u_body.w) * 0.5)));
    float shade = exp(-max(lift, 0.0) / 22.0) * 0.20 *
        (1.0 - smoothstep(u_reach * 0.45, u_reach, lift));
    vec2 rim = min(p, u_size - p);
    float inside = smoothstep(0.0, 10.0, min(rim.x, rim.y + 10.0 * step(p.y, u_size.y * 0.5)));
    vec3 halo = u_deep * 0.55 * glow * 0.35;
    cogl_color_out = vec4(colour * cover + halo * (1.0 - cover),
                          cover + (1.0 - cover) * max(glow * 0.5, shade));
    cogl_color_out *= mix(inside, 1.0, cover) * u_opacity;
}
`;

export const SEEKBAR_DECLARATIONS = `
uniform float u_size_x, u_size_y;
uniform float u_x0, u_x1, u_xh, u_cy;
uniform float u_scale, u_amp, u_phase, u_radius;
uniform float u_r, u_g, u_b, u_a, u_light, u_opacity;
`;

export const SEEKBAR_FRAGMENT = `
vec2 p = cogl_tex_coord_in[0].xy * vec2(u_size_x, u_size_y);
float rest_cov = 0.0;
if (u_xh < u_x1) {
    float rx = clamp(p.x, u_xh, u_x1);
    float d_rest = length(p - vec2(rx, u_cy)) - 1.5 * u_scale;
    rest_cov = smoothstep(0.6, -0.6, d_rest);
}

float cx = clamp(p.x, u_x0, u_xh);
float d_played;
if (u_amp < 0.05 || u_xh - u_x0 < 1.0) {
    d_played = length(p - vec2(cx, u_cy)) - 1.75 * u_scale;
} else {
    float fade = 40.0 * u_scale;
    float wl = 92.0 * u_scale;
    float k = 6.28318530718 / wl;
    float left = cx - u_x0;
    float right = u_xh - cx;
    float env = clamp(min(1.0, min(left / fade, right / fade)), 0.0, 1.0);
    float arg = k * (left - u_phase);
    float wy = u_cy + u_amp * env * sin(arg);
    float d_env = 0.0;
    if (left < fade && left <= right)
        d_env = 1.0 / fade;
    else if (right < fade && right < left)
        d_env = -1.0 / fade;
    float slope = u_amp * (d_env * sin(arg) + env * k * cos(arg));
    float d_curve = abs(p.y - wy) / sqrt(1.0 + slope * slope);
    d_played = (p.x >= u_x0 && p.x <= u_xh
        ? d_curve : length(p - vec2(cx, u_cy))) - 1.75 * u_scale;
}
float played_cov = smoothstep(0.6, -0.6, d_played);
float d_handle = length(p - vec2(u_xh, u_cy)) - u_radius * u_scale;
float handle_cov = smoothstep(0.6, -0.6, d_handle);
float fg_cov = max(played_cov, handle_cov);
vec4 fg = vec4(u_r, u_g, u_b, 1.0) * (fg_cov * u_a);
vec4 bg = mix(vec4(1.0) * 0.24, vec4(0.169, 0.102, 0.118, 1.0) * 0.20, u_light) * rest_cov;
cogl_color_out = (fg + bg * (1.0 - fg.a)) * u_opacity;
`;

export const MELT_DIRECT_DECLARATIONS = `
uniform float u_size_x, u_size_y;
uniform float u_radius;
uniform float u_progress;
uniform float u_direction;
uniform float u_incoming;
uniform float u_gain;
uniform float u_opacity;

${NOISE}
`;

export const MELT_DIRECT_FRAGMENT = `
vec2 u_size = vec2(u_size_x, u_size_y);
vec2 uv = cogl_tex_coord_in[0].xy;
float grain = noise(uv * 4.0) * 0.6 + noise(uv * 12.0) * 0.4;
float sweep = u_direction > 0.0 ? 1.0 - uv.x : uv.x;
float front = u_progress * 1.65 - (sweep * 0.8 + grain * 0.6);
float arrived = smoothstep(0.0, 0.12, front);
float melt = exp(-front * front * 22.0) * sin(3.14159 * u_progress);
vec2 pull = (vec2(noise(uv * 5.0 + 7.0), noise(uv * 5.0 + 19.0)) - 0.5) * melt * 0.62 +
    vec2(u_direction * melt * 0.16, 0.0);
if (u_incoming > 0.5)
    pull = -pull;
vec2 inset = min(vec2(2.5) / max(u_size, vec2(1.0)), vec2(0.49));
vec4 near = texture2D(cogl_sampler0, clamp(uv + pull, inset, 1.0 - inset));
vec3 colour = vec3(near.r,
                   texture2D(cogl_sampler0, clamp(uv + pull * 0.75, inset, 1.0 - inset)).g,
                   texture2D(cogl_sampler0, clamp(uv + pull * 0.5, inset, 1.0 - inset)).b);
colour += colour * melt * 0.5;
float grey = dot(colour, vec3(0.2126, 0.7152, 0.0722)) * 0.72;
colour = mix(vec3(grey), colour, 0.4 + 0.6 * u_gain);

vec2 p = uv * u_size;
vec2 half_size = u_size * 0.5;
vec2 q = abs(p - half_size) - half_size + u_radius;
float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_radius;
float shown = smoothstep(0.5, -0.5, d) * mix(1.0, arrived, u_incoming);
cogl_color_out = vec4(min(colour, vec3(near.a)), near.a) * shown * u_opacity;
`;

export const RING_DECLARATIONS = `
uniform float u_size_x, u_size_y;
uniform float u_radius, u_stroke;
uniform float u_r, u_g, u_b, u_opacity;
`;

export const RING_FRAGMENT = `
vec2 size = vec2(u_size_x, u_size_y);
vec2 p = cogl_tex_coord_in[0].xy * size;
float inset = u_stroke * 0.5 + 1.0;
vec2 half_size = max(vec2(1.0), size * 0.5 - inset);
float r = min(u_radius, min(half_size.x, half_size.y));
vec2 q = abs(p - size * 0.5) - half_size + r;
float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
float cov = smoothstep(0.65, -0.65, abs(d) - u_stroke * 0.5);
cogl_color_out = vec4(u_r, u_g, u_b, 1.0) * (cov * u_opacity);
`;

export const RADIAL_DECLARATIONS = `
uniform float u_size_x, u_size_y;
uniform float u_time;
uniform float u_energy_x, u_energy_y, u_energy_z;
uniform float u_live, u_gain, u_motion, u_light;
uniform float u_c0_r, u_c0_g, u_c0_b;
uniform float u_c2_r, u_c2_g, u_c2_b;
uniform float u_opacity;
`;

export const RADIAL_FRAGMENT = `
vec2 size = vec2(u_size_x, u_size_y);
vec2 p = cogl_tex_coord_in[0].xy * size;
vec2 q = p - size * 0.5;
float r = length(q);
float R = min(size.x, size.y) * 0.5;
float disc_cov = smoothstep(0.65, -0.65, r - R);
if (disc_cov <= 0.0) {
    cogl_color_out = vec4(0.0);
} else {
    float step_a = 6.28318530718 / 48.0;
    float a = r > 1.0 ? mod(atan(q.y, q.x) + 1.57079632679, 6.28318530718) : 0.0;
    float k = mod(floor(a / step_a + 0.5), 48.0);
    float bar_a = k * step_a - 1.57079632679;
    vec2 dir = vec2(cos(bar_a), sin(bar_a));
    float along = dot(q, dir);
    float perp = abs(dot(q, vec2(-dir.y, dir.x)));
    float f = abs(k - 24.0) / 24.0;
    float motion_scale = 0.45 + 0.55 * u_motion;
    float amp;
    if (u_live > 0.5) {
        float freq = 1.0 - f;
        float band_e = freq < 0.5
            ? mix(u_energy_x, u_energy_y, freq * 2.0)
            : mix(u_energy_y, u_energy_z, (freq - 0.5) * 2.0);
        float wob = 0.55 + 0.45 * (0.5 + 0.5 * sin(u_time * 1.4 + freq * 14.0));
        amp = clamp(band_e * wob, 0.0, 1.0) * u_gain * motion_scale;
    } else {
        float wave = 0.22 +
            0.14 * sin(u_time * 0.65 + k * 0.261799) +
            0.06 * cos(u_time * 0.42 - k * 0.523598);
        float moving = step(0.01, u_motion);
        amp = mix(0.18, clamp(wave, 0.04, 0.55), moving * motion_scale) * u_gain;
    }
    float r1 = R * 0.554;
    float r2 = r1 + (0.027 + 0.365 * amp) * R;
    float hw = max(1.2, R * 0.017);
    float clamped_r = clamp(along, r1, r2);
    float bar_d = length(vec2(along - clamped_r, perp)) - hw;
    float bar_cov = smoothstep(0.65, -0.65, bar_d);
    vec3 bar_col = mix(vec3(u_c0_r, u_c0_g, u_c0_b), vec3(u_c2_r, u_c2_g, u_c2_b), f);
    vec4 disc = mix(vec4(0.059, 0.055, 0.071, 1.0) * 0.65,
                    vec4(0.169, 0.102, 0.118, 1.0) * 0.10, u_light) * disc_cov;
    vec4 bar = vec4(bar_col, 1.0) * bar_cov;
    cogl_color_out = (bar + disc * (1.0 - bar.a)) * u_opacity;
}
`;
