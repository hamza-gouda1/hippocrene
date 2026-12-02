#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Removes Hippocrene from the current user's GNOME Shell extensions directory.
# User GSettings are kept unless --remove-settings is passed. Never runs
# gnome-extensions or alters live desktop state.

set -euo pipefail

readonly UUID="hippocrene@hamza-gouda"
readonly SCHEMA_ID="org.gnome.shell.extensions.hippocrene"

remove_settings=0

usage() {
    cat <<'EOF'
Usage: ./uninstall.sh [OPTIONS]

Uninstall Hippocrene for the current user.

Options:
  --remove-settings  Reset all Hippocrene user GSettings keys to defaults
  --purge            Alias for --remove-settings
  -h, --help         Show this help message and exit
EOF
}

while (($# > 0)); do
    case "$1" in
        --remove-settings|--purge)
            remove_settings=1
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
    printf 'Error: Hippocrene uninstalls for the current user only; do not run with sudo.\n' >&2
    exit 1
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
EXT_PARENT="$DATA_HOME/gnome-shell/extensions"
TARGET_DIR="$EXT_PARENT/$UUID"

if [[ $TARGET_DIR != */gnome-shell/extensions/"$UUID" ]]; then
    printf 'Error: refusing unexpected target path: %s\n' "$TARGET_DIR" >&2
    exit 1
fi

tmp_schema_dir=''
cleanup() {
    if [[ -n $tmp_schema_dir && -d $tmp_schema_dir ]]; then
        rm -rf -- "${tmp_schema_dir:?}"
    fi
}
trap cleanup EXIT

if ((remove_settings == 1)); then
    for cmd in gsettings glib-compile-schemas mktemp cp; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            printf 'Error: required tool not found on PATH: %s\n' "$cmd" >&2
            exit 1
        fi
    done

    schema_dir=''
    if [[ -s $TARGET_DIR/schemas/gschemas.compiled ]]; then
        schema_dir="$TARGET_DIR/schemas"
    elif [[ -f $SCRIPT_DIR/extension/schemas/$SCHEMA_ID.gschema.xml ]]; then
        tmp_schema_dir=$(mktemp -d)
        cp -- "$SCRIPT_DIR/extension/schemas/$SCHEMA_ID.gschema.xml" "$tmp_schema_dir/"
        glib-compile-schemas --strict "$tmp_schema_dir"
        schema_dir="$tmp_schema_dir"
    else
        printf 'Error: cannot locate schema file to reset settings.\n' >&2
        exit 1
    fi

    gsettings --schemadir "$schema_dir" reset-recursively "$SCHEMA_ID"
    printf 'Reset GSettings for %s.\n' "$SCHEMA_ID"
    printf 'Note: any Spotify keyring tokens are managed separately in Preferences or Passwords and Keys.\n'
fi

if [[ -e $TARGET_DIR || -L $TARGET_DIR ]]; then
    rm -rf -- "${TARGET_DIR:?}"
    printf 'Removed Hippocrene from:\n  %s\n' "$TARGET_DIR"
else
    printf 'Hippocrene is not installed at:\n  %s\n' "$TARGET_DIR"
fi

if ((remove_settings == 0)); then
    printf 'User settings were kept. Re-run with --remove-settings to reset them.\n'
fi

printf 'If the extension is still enabled in GNOME Shell, disable it with:\n'
printf '  gnome-extensions disable %s\n' "$UUID"
