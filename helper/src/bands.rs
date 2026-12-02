// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

//! Three-band level meter built from one-pole filters. No FFT, no allocation.

pub const SAMPLE_RATE: u32 = 24_000;

const BASS_HZ: f32 = 160.0;
const MID_HZ: f32 = 2_000.0;
const FLOOR_DB: f32 = -60.0;
// Music carries far less energy in the upper bands, so each band gets its own
// gain to make typical material use most of the range.
const GAIN_DB: [f32; 3] = [4.0, 10.0, 16.0];
const TINY: f32 = 1.0e-20;

fn coefficient(cutoff: f32) -> f32 {
    1.0 - (-2.0 * std::f32::consts::PI * cutoff / SAMPLE_RATE as f32).exp()
}

pub struct Bands {
    a_bass: f32,
    a_mid: f32,
    low: f32,
    below_mid: f32,
}

impl Default for Bands {
    fn default() -> Self {
        Self::new()
    }
}

impl Bands {
    pub fn new() -> Self {
        Bands {
            a_bass: coefficient(BASS_HZ),
            a_mid: coefficient(MID_HZ),
            low: 0.0,
            below_mid: 0.0,
        }
    }

    /// Returns `[bass, mid, treble]`, each 0 to 255, for one frame of samples.
    pub fn process(&mut self, samples: &[i16]) -> [u8; 3] {
        if samples.is_empty() {
            return [0; 3];
        }
        let mut sum = [0.0f32; 3];
        for &s in samples {
            let x = f32::from(s) / 32768.0;
            self.low += self.a_bass * (x - self.low);
            self.below_mid += self.a_mid * (x - self.below_mid);
            // Without this, a decaying tail drifts into denormal numbers.
            if self.low.abs() < TINY {
                self.low = 0.0;
            }
            if self.below_mid.abs() < TINY {
                self.below_mid = 0.0;
            }
            let bass = self.low;
            let mid = self.below_mid - self.low;
            let treble = x - self.below_mid;
            sum[0] += bass * bass;
            sum[1] += mid * mid;
            sum[2] += treble * treble;
        }
        let n = samples.len() as f32;
        let mut out = [0u8; 3];
        for i in 0..3 {
            out[i] = to_level((sum[i] / n).sqrt(), GAIN_DB[i]);
        }
        out
    }

    #[cfg(test)]
    fn is_finite(&self) -> bool {
        self.low.is_finite() && self.below_mid.is_finite()
    }
}

fn to_level(rms: f32, gain_db: f32) -> u8 {
    if !rms.is_finite() || rms < 1.0e-9 {
        return 0;
    }
    let db = 20.0 * rms.log10() + gain_db;
    let t = (db - FLOOR_DB) / -FLOOR_DB;
    (t * 255.0).round().clamp(0.0, 255.0) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(freq: f32, amp: f32, n: usize) -> Vec<i16> {
        (0..n)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE as f32;
                (amp * 32767.0 * (2.0 * std::f32::consts::PI * freq * t).sin()) as i16
            })
            .collect()
    }

    fn settle(freq: f32, amp: f32) -> [u8; 3] {
        let mut b = Bands::new();
        let s = sine(freq, amp, 800);
        let mut out = [0; 3];
        for _ in 0..5 {
            out = b.process(&s);
        }
        out
    }

    #[test]
    fn silence_is_exactly_zero() {
        let mut b = Bands::new();
        assert_eq!(b.process(&[0i16; 800]), [0, 0, 0]);
        assert_eq!(b.process(&[]), [0, 0, 0]);
    }

    #[test]
    fn each_sine_wins_its_band() {
        let o = settle(60.0, 0.5);
        assert!(o[0] > o[1] && o[0] > o[2], "{o:?}");
        let o = settle(600.0, 0.5);
        assert!(o[1] > o[0] && o[1] > o[2], "{o:?}");
        let o = settle(6000.0, 0.5);
        assert!(o[2] > o[0] && o[2] > o[1], "{o:?}");
    }

    #[test]
    fn rises_with_amplitude_and_clamps() {
        let quiet = settle(600.0, 0.01)[1];
        let mid = settle(600.0, 0.1)[1];
        let loud = settle(600.0, 1.0)[1];
        assert!(quiet < mid && mid < loud, "{quiet} {mid} {loud}");
        assert_eq!(to_level(10.0, 16.0), 255);
        assert_eq!(to_level(1.0e-6, 0.0), 0);
    }

    #[test]
    fn stays_finite() {
        let mut b = Bands::new();
        b.process(&[i16::MAX; 800]);
        b.process(&[i16::MIN; 800]);
        for _ in 0..2000 {
            b.process(&[0i16; 800]);
        }
        assert!(b.is_finite());
        assert_eq!(b.process(&[0i16; 800]), [0, 0, 0]);
        let full: Vec<i16> = (0..800)
            .map(|i| if i % 2 == 0 { i16::MIN } else { i16::MAX })
            .collect();
        for _ in 0..10 {
            b.process(&full);
        }
        assert!(b.is_finite());
    }

    fn pink_noise(seed: u64, target_rms: f32, n: usize) -> Vec<i16> {
        let mut s = seed;
        let mut b0 = 0.0f32;
        let mut b1 = 0.0f32;
        let mut b2 = 0.0f32;
        let mut b3 = 0.0f32;
        let mut b4 = 0.0f32;
        let mut b5 = 0.0f32;
        let mut b6 = 0.0f32;
        let mut raw = Vec::with_capacity(n);
        for _ in 0..n {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1);
            let white = ((s >> 33) as f32 / (u32::MAX as f32 / 2.0)) - 1.0;
            b0 = 0.99886 * b0 + white * 0.0555179;
            b1 = 0.99332 * b1 + white * 0.0750759;
            b2 = 0.96900 * b2 + white * 0.153_852;
            b3 = 0.86650 * b3 + white * 0.3104856;
            b4 = 0.55000 * b4 + white * 0.5329522;
            b5 = -0.7616 * b5 - white * 0.0168980;
            let pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
            b6 = white * 0.115926;
            raw.push(pink);
        }
        let rms = (raw.iter().map(|v| v * v).sum::<f32>() / n as f32).sqrt();
        let gain = if rms > 0.0 { target_rms / rms } else { 0.0 };
        raw.into_iter()
            .map(|v| (v * gain * 32767.0).round().clamp(-32767.0, 32767.0) as i16)
            .collect()
    }

    fn avg_levels(samples: &[i16], frame_len: usize) -> [f32; 3] {
        let mut b = Bands::new();
        let mut acc = [0.0f32; 3];
        let mut count = 0usize;
        for (i, chunk) in samples.chunks_exact(frame_len).enumerate() {
            let out = b.process(chunk);
            if i >= 4 {
                for j in 0..3 {
                    acc[j] += f32::from(out[j]);
                }
                count += 1;
            }
        }
        [
            acc[0] / count as f32,
            acc[1] / count as f32,
            acc[2] / count as f32,
        ]
    }

    #[test]
    fn pink_noise_band_gains_active_and_monotonic() {
        let frame = 800;
        let quiet = avg_levels(
            &pink_noise(11, 10.0f32.powf(-26.0 / 20.0), frame * 30),
            frame,
        );
        let typical = avg_levels(
            &pink_noise(22, 10.0f32.powf(-14.0 / 20.0), frame * 30),
            frame,
        );
        let loud = avg_levels(
            &pink_noise(33, 10.0f32.powf(-6.0 / 20.0), frame * 30),
            frame,
        );
        eprintln!("pink -26 dBFS: {quiet:.1?}");
        eprintln!("pink -14 dBFS: {typical:.1?}");
        eprintln!("pink  -6 dBFS: {loud:.1?}");
        for band in 0..3 {
            assert!(
                typical[band] > 40.0 && typical[band] < 245.0,
                "band {band} out of useful range at -14 dBFS: {typical:?}"
            );
            assert!(
                quiet[band] < typical[band] && typical[band] < loud[band],
                "band {band} not monotonic: {quiet:?} {typical:?} {loud:?}"
            );
        }
    }

    #[test]
    fn synthetic_music_mix_and_kick_burst() {
        let frame = 800;
        let total = frame * 30;
        let freqs = [
            (60.0f32, 0.14f32),
            (120.0, 0.10),
            (440.0, 0.08),
            (880.0, 0.06),
            (3500.0, 0.03),
            (7000.0, 0.02),
        ];
        let mix: Vec<i16> = (0..total)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE as f32;
                let s: f32 = freqs
                    .iter()
                    .map(|(f, a)| a * (2.0 * std::f32::consts::PI * f * t).sin())
                    .sum();
                (s * 32767.0).round().clamp(-32767.0, 32767.0) as i16
            })
            .collect();
        let steady = avg_levels(&mix, frame);
        eprintln!("synthetic music steady: {steady:.1?}");
        for band in 0..3 {
            assert!(
                steady[band] > 40.0 && steady[band] < 245.0,
                "steady={steady:?}"
            );
        }

        // Inject a 70 Hz kick burst for 3 frames after settling.
        let mut b = Bands::new();
        for chunk in mix.chunks_exact(frame).take(10) {
            b.process(chunk);
        }
        let before = b.process(&mix[0..frame]);
        let kick: Vec<i16> = (0..frame)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE as f32;
                let s = 0.45 * (2.0 * std::f32::consts::PI * 70.0 * t).sin();
                (s * 32767.0).round() as i16
            })
            .collect();
        let during = b.process(&kick);
        eprintln!("kick before={before:?} during={during:?}");
        assert!(
            during[0] > before[0] + 15,
            "kick raised bass: {before:?} -> {during:?}"
        );
        assert!(
            during[0] > during[1] && during[0] > during[2],
            "kick wins bass: {during:?}"
        );
    }

    #[test]
    fn band_sweeps_dominate_own_band() {
        let sweep = |f0: f32, f1: f32| -> [f32; 3] {
            let n = 800 * 20;
            let mut phase = 0.0f32;
            let samples: Vec<i16> = (0..n)
                .map(|i| {
                    let frac = i as f32 / n as f32;
                    let freq = f0 + (f1 - f0) * frac;
                    phase += 2.0 * std::f32::consts::PI * freq / SAMPLE_RATE as f32;
                    (0.35 * 32767.0 * phase.sin()) as i16
                })
                .collect();
            avg_levels(&samples, 800)
        };
        let low = sweep(40.0, 100.0);
        let mid = sweep(300.0, 1500.0);
        let high = sweep(3000.0, 9000.0);
        eprintln!("sweeps low={low:.1?} mid={mid:.1?} high={high:.1?}");
        assert!(low[0] > low[1] && low[0] > low[2], "{low:?}");
        assert!(mid[1] > mid[0] && mid[1] > mid[2], "{mid:?}");
        assert!(high[2] > high[0] && high[2] > high[1], "{high:?}");
    }
}
