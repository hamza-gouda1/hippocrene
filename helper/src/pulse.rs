// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hamza Gouda

//! The only module with `unsafe`: PulseAudio capture and process hygiene.
#![allow(unsafe_code)]

use std::ffi::{c_char, c_int, c_ulong, c_void, CStr};
use std::ptr;

/// The only source this program asks for: what the speakers play. Nothing it
/// accepts, on the command line or otherwise, can change the request.
pub const SOURCE: &CStr = c"@DEFAULT_MONITOR@";

const APP_NAME: &str = "Hippocrene";
const APP_ID: &str = "io.github.hamza_gouda1.Hippocrene.Levels";

const PA_STREAM_RECORD: c_int = 2;
#[cfg(target_endian = "big")]
const PA_SAMPLE_S16NE: c_int = 4;
#[cfg(not(target_endian = "big"))]
const PA_SAMPLE_S16NE: c_int = 3;
const PR_SET_PDEATHSIG: c_int = 1;
const SIGTERM: c_int = 15;

#[repr(C)]
struct SampleSpec {
    format: c_int,
    rate: u32,
    channels: u8,
}

#[repr(C)]
struct BufferAttr {
    maxlength: u32,
    tlength: u32,
    prebuf: u32,
    minreq: u32,
    fragsize: u32,
}

enum PaSimple {}

#[link(name = "pulse-simple")]
extern "C" {
    fn pa_simple_new(
        server: *const c_char,
        name: *const c_char,
        dir: c_int,
        dev: *const c_char,
        stream_name: *const c_char,
        ss: *const SampleSpec,
        map: *const c_void,
        attr: *const BufferAttr,
        error: *mut c_int,
    ) -> *mut PaSimple;
    fn pa_simple_read(
        s: *mut PaSimple,
        data: *mut c_void,
        bytes: usize,
        error: *mut c_int,
    ) -> c_int;
    fn pa_simple_free(s: *mut PaSimple);
}

extern "C" {
    fn prctl(option: c_int, ...) -> c_int;
    fn getppid() -> c_int;
}

/// Ask the kernel to send SIGTERM when the parent exits. Returns false if the
/// parent changed while this was being set up. A parent lost even earlier goes
/// unnoticed here, because orphans may be adopted by a process other than PID 1;
/// the closed pipe then ends this process at its next write.
pub fn die_with_parent() -> bool {
    // SAFETY: glibc's variadic prctl takes 5 machine-word arguments on all Linux
    // ABIs; passing trailing zeros avoids reading uninitialized va_args.
    unsafe {
        let parent_before = getppid();
        let rc = prctl(
            PR_SET_PDEATHSIG,
            SIGTERM as c_ulong,
            0 as c_ulong,
            0 as c_ulong,
            0 as c_ulong,
        );
        rc == 0 && getppid() == parent_before && parent_before != 1
    }
}

/// Set once at start-up, before any thread exists.
pub fn set_identity() {
    std::env::set_var("PULSE_PROP_application.name", APP_NAME);
    std::env::set_var("PULSE_PROP_application.id", APP_ID);
}

pub struct Capture {
    handle: *mut PaSimple,
}

impl Capture {
    /// `frame_samples` is both the read size and the fragment size, so each
    /// read returns as soon as one frame has been captured.
    pub fn open(sample_rate: u32, frame_samples: usize) -> Option<Capture> {
        let frag_bytes = frame_samples.checked_mul(2)?;
        let fragsize = u32::try_from(frag_bytes).ok()?;
        let spec = SampleSpec {
            format: PA_SAMPLE_S16NE,
            rate: sample_rate,
            channels: 1,
        };
        let attr = BufferAttr {
            maxlength: u32::MAX,
            tlength: u32::MAX,
            prebuf: u32::MAX,
            minreq: u32::MAX,
            fragsize,
        };
        let name = c"Hippocrene";
        let stream = c"Speaker levels";
        let mut err: c_int = 0;
        // SAFETY: every pointer refers to a live, correctly laid out value or a
        // NUL-terminated string that outlives the call; a null server and map
        // select the defaults, and `err` is a valid out parameter.
        let handle = unsafe {
            pa_simple_new(
                ptr::null(),
                name.as_ptr(),
                PA_STREAM_RECORD,
                SOURCE.as_ptr(),
                stream.as_ptr(),
                &spec,
                ptr::null(),
                &attr,
                &mut err,
            )
        };
        if handle.is_null() {
            None
        } else {
            Some(Capture { handle })
        }
    }

    /// Fills the whole slice with samples. Returns false when the stream fails.
    pub fn read(&mut self, buf: &mut [i16]) -> bool {
        let mut err: c_int = 0;
        // SAFETY: `handle` is non-null and owned by self until Drop; the
        // pointer and byte count describe exactly the writable slice.
        let r = unsafe {
            pa_simple_read(
                self.handle,
                buf.as_mut_ptr().cast(),
                std::mem::size_of_val(buf),
                &mut err,
            )
        };
        r >= 0
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        // SAFETY: `handle` came from a successful pa_simple_new and is freed
        // exactly once, here.
        unsafe { pa_simple_free(self.handle) };
    }
}
