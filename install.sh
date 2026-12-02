#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Installs Hippocrene for the current user only, builds the optional Rust
# audio-level helper, compiles GSettings schemas, and atomically replaces any
# previous installation without enabling the extension or altering user state.

set -euo pipefail

readonly UUID="hippocrene@hamza-gouda"
readonly SCHEMA_ID="org.gnome.shell.extensions.hippocrene"
readonly DOMAIN="hippocrene"
readonly EXPECTED_SHELL_MAJOR="46"

build_helper=1

usage() {
    cat <<'EOF'
Usage: ./install.sh [OPTIONS]

Install Hippocrene for the current user.

Options:
  --no-helper   Install without building the Rust audio-level helper
  -h, --help    Show this help message and exit
EOF
}

while (($# > 0)); do
    case "$1" in
        --no-helper)
            build_helper=0
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            printf 'Error: unknown option: %s\n\n' "$1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

if [[ -n ${SUDO_USER:-} ]]; then
    printf 'Error: Hippocrene installs for the current user only; do not run with sudo.\n' >&2
    exit 1
fi

if [[ $(id -u) -eq 0 ]]; then
    printf 'Warning: running as root; installing into root user data directory.\n' >&2
fi

if [[ -z ${HOME:-} ]]; then
    printf 'Error: HOME must be set.\n' >&2
    exit 1
fi

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
if [[ $DATA_HOME != /* ]]; then
    printf 'Error: XDG_DATA_HOME must be an absolute path (got: %s).\n' "$DATA_HOME" >&2
    exit 1
fi

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
EXT_SRC="$SCRIPT_DIR/extension"
HELPER_DIR="$SCRIPT_DIR/helper"
EXT_PARENT="$DATA_HOME/gnome-shell/extensions"
TARGET_DIR="$EXT_PARENT/$UUID"

# Check all source files and required tools before touching any target directory.
missing_sources=()
for req_file in \
    "$SCRIPT_DIR/LICENSE" \
    "$EXT_SRC/metadata.json" \
    "$EXT_SRC/extension.js" \
    "$EXT_SRC/prefs.js" \
    "$EXT_SRC/stylesheet.css" \
    "$EXT_SRC/schemas/$SCHEMA_ID.gschema.xml"; do
    if [[ ! -f $req_file ]]; then
        missing_sources+=("$req_file")
    fi
done

shopt -s nullglob
lib_files=("$EXT_SRC/lib/"*.js)
po_files=("$SCRIPT_DIR/po/"*.po)
shopt -u nullglob

if ((${#lib_files[@]} == 0)); then
    missing_sources+=("$EXT_SRC/lib/*.js")
fi

if ((build_helper == 1)) && [[ ! -f $HELPER_DIR/Cargo.toml ]]; then
    missing_sources+=("$HELPER_DIR/Cargo.toml")
fi

if ((${#missing_sources[@]} > 0)); then
    printf 'Error: missing required source files:\n' >&2
    for src in "${missing_sources[@]}"; do
        printf '  - %s\n' "$src" >&2
    done
    exit 1
fi

for cmd in glib-compile-schemas install mktemp cp mv rm; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        printf 'Error: required tool not found on PATH: %s\n' "$cmd" >&2
        exit 1
    fi
done

if ((build_helper == 1)); then
    if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then
        printf 'Error: cargo and rustc are required to build the sound helper.\n' >&2
        printf 'Install Rust, or run ./install.sh --no-helper to install without it (Hippocrene works without the helper using gentle motion).\n' >&2
        exit 1
    fi
    if command -v pkg-config >/dev/null 2>&1 && ! pkg-config --exists libpulse-simple; then
        printf 'Error: libpulse-simple development files were not found (for example libpulse-dev or pulseaudio-libs-devel).\n' >&2
        printf 'Install them, or run ./install.sh --no-helper to install without the sound helper.\n' >&2
        exit 1
    fi
fi

if command -v gnome-shell >/dev/null 2>&1; then
    shell_ver_out=$(gnome-shell --version 2>/dev/null || true)
    if [[ $shell_ver_out =~ ([0-9]+)(\.[0-9]+)? ]]; then
        shell_major=${BASH_REMATCH[1]}
        if [[ $shell_major != "$EXPECTED_SHELL_MAJOR" ]]; then
            printf 'Warning: detected %s; Hippocrene targets GNOME Shell %s.\n' \
                "$shell_ver_out" "$EXPECTED_SHELL_MAJOR" >&2
        fi
    fi
fi

stage=''
backup_dir=''
tmp_bin=''
swapped=0
cleaned=0

cleanup() {
    if ((cleaned == 1)); then
        return 0
    fi
    cleaned=1
    set +e
    trap '' INT TERM HUP

    if [[ -n $tmp_bin && -e $tmp_bin ]]; then
        rm -f -- "$tmp_bin"
    fi

    if ((swapped == 0)) && [[ -n $backup_dir ]] &&
       [[ -e $backup_dir/old || -L $backup_dir/old ]] &&
       [[ ! -e $TARGET_DIR && ! -L $TARGET_DIR ]]; then
        mv -- "$backup_dir/old" "$TARGET_DIR"
    fi

    if [[ -n $stage && -d $stage ]]; then
        rm -rf -- "${stage:?}"
    fi
    if [[ -n $backup_dir && -d $backup_dir ]]; then
        rm -rf -- "${backup_dir:?}"
    fi
}

on_signal() {
    local code=$1
    cleanup
    exit "$code"
}

trap cleanup EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

built_bin=''
if ((build_helper == 1)); then
    printf 'Building %s...\n' "hippocrene-levels"
    cargo build --release --locked --offline --manifest-path "$HELPER_DIR/Cargo.toml"
    target_root="${CARGO_TARGET_DIR:-$HELPER_DIR/target}"
    built_bin="$target_root/release/hippocrene-levels"
    if [[ ! -f $built_bin || ! -x $built_bin ]]; then
        printf 'Error: built helper binary missing or not executable: %s\n' "$built_bin" >&2
        exit 1
    fi
fi

mkdir -p -- "$EXT_PARENT"
stage=$(mktemp -d -- "$EXT_PARENT/.hippocrene-stage.XXXXXX")

mkdir -p -- "$stage/lib" "$stage/schemas"
install -m 0644 -- "$EXT_SRC/metadata.json" "$stage/metadata.json"
install -m 0644 -- "$EXT_SRC/extension.js" "$stage/extension.js"
install -m 0644 -- "$EXT_SRC/prefs.js" "$stage/prefs.js"
install -m 0644 -- "$EXT_SRC/stylesheet.css" "$stage/stylesheet.css"
install -m 0644 -- "$SCRIPT_DIR/LICENSE" "$stage/LICENSE"

for js_file in "${lib_files[@]}"; do
    install -m 0644 -- "$js_file" "$stage/lib/"
done

install -m 0644 -- "$EXT_SRC/schemas/$SCHEMA_ID.gschema.xml" "$stage/schemas/"
glib-compile-schemas --strict "$stage/schemas"
if [[ ! -s $stage/schemas/gschemas.compiled ]]; then
    printf 'Error: compiled schema missing after glib-compile-schemas.\n' >&2
    exit 1
fi

if ((${#po_files[@]} > 0)); then
    if command -v msgfmt >/dev/null 2>&1; then
        for po_file in "${po_files[@]}"; do
            lang=$(basename -- "$po_file" .po)
            if [[ ! $lang =~ ^[A-Za-z0-9_@.-]+$ ]]; then
                printf 'Error: invalid translation locale name: %s\n' "$lang" >&2
                exit 1
            fi
            mo_dir="$stage/locale/$lang/LC_MESSAGES"
            mkdir -p -- "$mo_dir"
            msgfmt -o "$mo_dir/$DOMAIN.mo" -- "$po_file"
        done
    else
        printf 'Warning: msgfmt not found; skipping translation compilation.\n' >&2
    fi
fi

if ((build_helper == 1)); then
    mkdir -p -- "$stage/bin"
    install -m 0755 -- "$built_bin" "$stage/bin/hippocrene-levels"
    if [[ -w $EXT_SRC ]]; then
        mkdir -p -- "$EXT_SRC/bin"
        tmp_bin=$(mktemp -- "$EXT_SRC/bin/.hippocrene-levels.XXXXXX")
        install -m 0755 -- "$built_bin" "$tmp_bin"
        mv -f -- "$tmp_bin" "$EXT_SRC/bin/hippocrene-levels"
        tmp_bin=''
    fi
fi

# Keep directory swap non-interruptible until TARGET_DIR is back in place.
trap '' INT TERM HUP
if [[ -e $TARGET_DIR || -L $TARGET_DIR ]]; then
    backup_dir=$(mktemp -d -- "$EXT_PARENT/.hippocrene-backup.XXXXXX")
    mv -- "$TARGET_DIR" "$backup_dir/old"
fi
mv -T -- "$stage" "$TARGET_DIR"
swapped=1
stage=''
if [[ -n $backup_dir && -d $backup_dir ]]; then
    rm -rf -- "${backup_dir:?}"
    backup_dir=''
fi
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

printf '\nInstalled Hippocrene to:\n  %s\n' "$TARGET_DIR"
if ((build_helper == 1)); then
    printf 'Built and installed sound helper:\n  %s/bin/hippocrene-levels\n' "$TARGET_DIR"
    if [[ -x $EXT_SRC/bin/hippocrene-levels ]]; then
        printf 'Copied helper binary for local development:\n  %s/bin/hippocrene-levels\n' "$EXT_SRC"
    fi
else
    printf 'Installed without the sound helper (--no-helper). Hippocrene works with gentle motion; re-run ./install.sh later to add live sound levels.\n'
fi

printf '\nUser settings were preserved and no extensions were enabled or disabled.\n'
printf 'Next steps:\n'
printf '  gnome-extensions enable %s\n' "$UUID"
printf '  # Optional: disable Media Controls if installed (check UUID with: gnome-extensions list --enabled)\n'
printf '  gnome-extensions disable mediacontrols@cliffniff.github.com\n'
printf 'On Wayland, log out and log back in before enabling if GNOME Shell has not picked up the new files.\n'
