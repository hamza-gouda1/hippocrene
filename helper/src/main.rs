// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

#![deny(unsafe_code)]

mod bands;
mod pulse;

use std::io::{self, Write};
use std::process::ExitCode;

const USAGE: &str = "\
Usage: hippocrene-levels [--fps N]
Writes three bytes per frame (bass, mid, treble; 0-255) to standard output.
  --fps N    frames per second, 10 to 60 (default 30)
  --help     show this text
  --version  show the version
";

const DEFAULT_FPS: u32 = 30;
const MAX_FRAME_SAMPLES: usize = (bands::SAMPLE_RATE / 10) as usize;

#[derive(Debug, PartialEq)]
enum Command {
    Run(u32),
    Help,
    Version,
}

fn parse_fps(text: &str) -> Result<u32, String> {
    match text.parse::<u32>() {
        Ok(n) if (10..=60).contains(&n) => Ok(n),
        _ => Err(format!("invalid --fps value: {text}")),
    }
}

fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<Command, String> {
    let mut fps = DEFAULT_FPS;
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--help" | "-h" => return Ok(Command::Help),
            "--version" | "-V" => return Ok(Command::Version),
            "--fps" => {
                let v = it.next().ok_or("--fps needs a value")?;
                fps = parse_fps(&v)?;
            }
            other => match other.strip_prefix("--fps=") {
                Some(v) => fps = parse_fps(v)?,
                None => return Err(format!("unknown argument: {other}")),
            },
        }
    }
    Ok(Command::Run(fps))
}

fn run(fps: u32) -> u8 {
    pulse::set_identity();
    if !pulse::die_with_parent() {
        return 0;
    }
    let frame = (bands::SAMPLE_RATE / fps) as usize;
    let Some(mut capture) = pulse::Capture::open(bands::SAMPLE_RATE, frame) else {
        eprintln!("hippocrene-levels: could not connect to the audio server");
        return 3;
    };
    let mut buf = [0i16; MAX_FRAME_SAMPLES];
    let mut bands = bands::Bands::new();
    let mut out = io::stdout().lock();
    loop {
        if !capture.read(&mut buf[..frame]) {
            eprintln!("hippocrene-levels: audio stream lost");
            return 4;
        }
        let levels = bands.process(&buf[..frame]);
        if out.write_all(&levels).and_then(|()| out.flush()).is_err() {
            return 0;
        }
    }
}

fn main() -> ExitCode {
    match parse_args(std::env::args().skip(1)) {
        Ok(Command::Help) => {
            print!("{USAGE}");
            ExitCode::SUCCESS
        }
        Ok(Command::Version) => {
            println!("hippocrene-levels {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Command::Run(fps)) => ExitCode::from(run(fps)),
        Err(message) => {
            eprintln!("hippocrene-levels: {message}\n{USAGE}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(args: &[&str]) -> Result<Command, String> {
        parse_args(args.iter().map(|s| s.to_string()))
    }

    #[test]
    fn defaults_and_fps() {
        assert_eq!(p(&[]), Ok(Command::Run(30)));
        assert_eq!(p(&["--fps", "10"]), Ok(Command::Run(10)));
        assert_eq!(p(&["--fps=60"]), Ok(Command::Run(60)));
        assert_eq!(p(&["--help"]), Ok(Command::Help));
        assert_eq!(p(&["--version"]), Ok(Command::Version));
    }

    #[test]
    fn bad_values_are_rejected() {
        for bad in [
            &["--fps"][..],
            &["--fps", "9"],
            &["--fps", "61"],
            &["--fps", "abc"],
            &["--fps", "-5"],
            &["--fps="],
            &["--fps=3.5"],
            &["extra"],
        ] {
            assert!(p(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn source_is_fixed_to_the_monitor() {
        assert!(pulse::SOURCE.to_bytes().ends_with(b"MONITOR@"));
        for arg in ["--source", "--device", "--monitor", "--source=mic"] {
            assert!(p(&[arg]).is_err() && p(&[arg, "x"]).is_err(), "{arg}");
        }
    }
}
