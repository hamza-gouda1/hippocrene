# Contributing to Hippocrene

Thank you for contributing to Hippocrene. Please read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before making changes so new code matches the project's lifecycle, privacy, and performance rules.

## Rules to keep intact

- **Never block GNOME Shell.** File, network, D-Bus, and subprocess operations must be asynchronous and accept a `Gio.Cancellable`. Never decode artwork on the main thread when the thumbnailer path is used.
- **Undo everything in `disable()` / `destroy()`.** Every signal handler, main-loop source, actor, effect, cancellable, and subprocess must have a single owner and an idempotent `destroy()`.
- **Nothing runs at rest.** Stop frame callbacks when settled, paused, or hidden.
- **Privacy invariants stay fixed.** Keep `live-levels` off by default, keep `hippocrene-levels` bound to `@DEFAULT_MONITOR@` only, never disguise the helper to hide GNOME's microphone indicator, and never write tokens, audio, titles, or artwork addresses to disk or logs.
- **Public-repo hygiene.** Never include personal paths, credentials, tokens, client IDs, or private emails in code, tests, docs, or screenshots.
- **Licence headers.** Include `SPDX-License-Identifier: GPL-3.0-or-later` and copyright headers in source files, scripts, stylesheets, schemas, and workflows.

## Local checks

Run these checks before opening a pull request:

```bash
# Repository hygiene, SPDX headers, ShellCheck, JS syntax, Python syntax, schemas, translations
./tools/check-repo.sh

# Pure logic, D-Bus, artwork, Spotify, and helper lifecycle tests
./tests/run.sh

# GTK 4 / Libadwaita Preferences smoke test (isolated Broadway session)
./tools/qa/test-prefs.sh

# Isolated installer, uninstaller, and repeatable archive checks
./tests/test-install.sh

# Optional Rust helper checks
cargo fmt --manifest-path helper/Cargo.toml -- --check
cargo clippy --manifest-path helper/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path helper/Cargo.toml
cargo build --release --locked --offline --manifest-path helper/Cargo.toml
```

When changing visual behaviour, shader code, compatibility, or memory usage, run the relevant isolated GNOME Shell scenes listed in [docs/RELEASE_CHECKS.md](docs/RELEASE_CHECKS.md):

```bash
export HPQA_EGL_VENDOR=/usr/share/glvnd/egl_vendor.d/50_mesa.json
OUT=$(mktemp -d) && tools/qa/run.sh player "$OUT"
```

Inspect screenshots with your own eyes and verify `failed` is empty before cleaning up temporary folders.

## Translations

After changing any `_()` / `ngettext()` string in `extension/`:

```bash
xgettext --from-code=UTF-8 --language=JavaScript --keyword=_ --keyword=N_ --keyword=ngettext:1,2 \
  --package-name=Hippocrene --package-version=0.1.0 --copyright-holder="Hamza Gouda" \
  --msgid-bugs-address="https://github.com/hamza-gouda1/hippocrene/issues" \
  --output=po/hippocrene.pot extension/extension.js extension/prefs.js extension/lib/*.js
msgmerge --update po/ar.po po/hippocrene.pot
t=$(mktemp -d) && msgfmt --check --strict -o "$t/ar.mo" po/ar.po && rm -rf -- "${t:?}"
```

## Commit style

Use focused, single-purpose commits written as `area: short present-tense summary` (for example `liquid: share direct-stage effect pipeline` or `prefs: warn on GNOME shortcut conflicts`). Explain **why** in the commit body whenever behaviour or a tricky constraint is non-obvious.
