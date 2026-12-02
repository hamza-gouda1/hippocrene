## Summary

<!-- Describe what this change does and why. -->

## Checks run locally

- [ ] `./tools/check-repo.sh`
- [ ] `./tests/run.sh`
- [ ] `./tools/qa/test-prefs.sh`
- [ ] `./tests/test-install.sh`
- [ ] Rust checks (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo build --release --locked`)
- [ ] Relevant isolated GNOME Shell scene(s) under `HPQA_EGL_VENDOR=/usr/share/glvnd/egl_vendor.d/50_mesa.json tools/qa/run.sh`

## Privacy & architecture checklist

- [ ] No blocking I/O on the GNOME Shell main thread; all resources cleaned up in `destroy()` / `disable()`.
- [ ] Frame callbacks stop when still, paused, or hidden (`0 fps`).
- [ ] Live sound stays off by default; helper reads strictly `@DEFAULT_MONITOR@` and does not disguise GNOME's privacy indicator.
- [ ] No secrets, tokens, client IDs, personal paths, or private files included.
