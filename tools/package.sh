#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Builds a repeatable, allowlisted GNOME Shell extension release archive for
# Hippocrene and verifies archive integrity, metadata, and file contents.

set -euo pipefail

readonly UUID="hippocrene@hamza-gouda"
readonly SCHEMA_ID="org.gnome.shell.extensions.hippocrene"
readonly DOMAIN="hippocrene"

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
out_dir="$SCRIPT_DIR/dist"
verify_path=''

usage() {
    cat <<'EOF'
Usage:
  ./tools/package.sh [--out-dir DIR]
  ./tools/package.sh --verify ARCHIVE

Build or verify a repeatable Hippocrene release archive.

Options:
  --out-dir DIR    Output directory (default: ./dist)
  --verify FILE    Verify an existing .shell-extension.zip against the allowlist
  -h, --help       Show this help message and exit
EOF
}

while (($# > 0)); do
    case "$1" in
        --out-dir)
            if (($# < 2)) || [[ -z $2 ]]; then
                printf 'Error: --out-dir requires a directory path.\n' >&2
                exit 2
            fi
            out_dir="$2"
            shift 2
            ;;
        --verify)
            if (($# < 2)) || [[ -z $2 ]]; then
                printf 'Error: --verify requires an archive path.\n' >&2
                exit 2
            fi
            verify_path="$2"
            shift 2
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

for cmd in python3 sha256sum; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        printf 'Error: required tool not found on PATH: %s\n' "$cmd" >&2
        exit 1
    fi
done

verify_archive() {
    local archive=$1
    local expected_lib_list=${2:-}
    python3 - "$archive" "$expected_lib_list" <<'PY'
import json
import posixpath
import re
import stat
import sys
import zipfile

archive_path = sys.argv[1]
expected_libs_raw = sys.argv[2]

EXPECTED_EXACT = {
    "metadata.json",
    "extension.js",
    "prefs.js",
    "stylesheet.css",
    "LICENSE",
    "schemas/org.gnome.shell.extensions.hippocrene.gschema.xml",
}
LIB_RE = re.compile(r"^lib/[A-Za-z0-9_.-]+\.js\Z")
LOCALE_RE = re.compile(r"^locale/[A-Za-z0-9_@.-]+/LC_MESSAGES/hippocrene\.mo\Z")

with zipfile.ZipFile(archive_path, "r") as zf:
    bad_member = zf.testzip()
    if bad_member is not None:
        raise SystemExit(f"Archive CRC check failed on member: {bad_member}")

    seen = set()
    libs = set()
    for info in zf.infolist():
        name = info.filename
        if not name or name.endswith("/") or info.is_dir():
            raise SystemExit(f"Directory or empty entry not allowed: {name!r}")
        if "\\" in name or name.startswith("/") or any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
            raise SystemExit(f"Unsafe archive entry path: {name!r}")
        if name in seen:
            raise SystemExit(f"Duplicate archive entry: {name}")
        seen.add(name)

        perm = (info.external_attr >> 16)
        mode = perm & 0o170000
        if mode not in (0, stat.S_IFREG) or (perm & 0o6000) != 0:
            raise SystemExit(f"Unsafe file type or permissions in archive: {name} ({oct(perm)})")

        parts = name.split("/")
        if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
            raise SystemExit(f"Invalid or hidden path component in: {name}")
        if posixpath.normpath(name) != name:
            raise SystemExit(f"Non-normalized archive path: {name}")

        if name in EXPECTED_EXACT:
            continue
        if LIB_RE.match(name):
            libs.add(name)
            continue
        if LOCALE_RE.match(name):
            continue
        raise SystemExit(f"Disallowed file in archive: {name}")

    missing = sorted(EXPECTED_EXACT - seen)
    if missing:
        raise SystemExit(f"Missing required files in archive: {', '.join(missing)}")
    if not libs:
        raise SystemExit("Archive must include at least one lib/*.js module")

    if expected_libs_raw:
        expected_libs = {line.strip() for line in expected_libs_raw.splitlines() if line.strip()}
        if libs != expected_libs:
            diff_missing = sorted(expected_libs - libs)
            diff_extra = sorted(libs - expected_libs)
            raise SystemExit(
                f"lib/*.js mismatch: missing={diff_missing} extra={diff_extra}"
            )

    meta = json.loads(zf.read("metadata.json").decode("utf-8"))
    if meta.get("uuid") != "hippocrene@hamza-gouda":
        raise SystemExit(f"Unexpected metadata uuid: {meta.get('uuid')!r}")
    if meta.get("settings-schema") != "org.gnome.shell.extensions.hippocrene":
        raise SystemExit(f"Unexpected metadata settings-schema: {meta.get('settings-schema')!r}")
    if meta.get("gettext-domain") != "hippocrene":
        raise SystemExit(f"Unexpected metadata gettext-domain: {meta.get('gettext-domain')!r}")
    if meta.get("shell-version") != ["46"]:
        raise SystemExit(f"Unexpected metadata shell-version: {meta.get('shell-version')!r}")
    version_name = meta.get("version-name")
    if not isinstance(version_name, str) or not version_name.strip():
        raise SystemExit("metadata.json missing non-empty version-name")
    # GNOME 44 and later compile schemas on install, and extensions.gnome.org
    # rejects 45+ packages that ship them.
    if "schemas/gschemas.compiled" in zf.namelist():
        raise SystemExit("schemas/gschemas.compiled must not be shipped")

print(f"Verified archive ({len(seen)} files): {archive_path}")
PY
}

if [[ -n $verify_path ]]; then
    if [[ ! -f $verify_path ]]; then
        printf 'Error: archive not found: %s\n' "$verify_path" >&2
        exit 1
    fi
    verify_archive "$verify_path"
    exit 0
fi

for cmd in glib-compile-schemas install mktemp mv rm; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        printf 'Error: required tool not found on PATH: %s\n' "$cmd" >&2
        exit 1
    fi
done

EXT_SRC="$SCRIPT_DIR/extension"
for req_file in \
    "$SCRIPT_DIR/LICENSE" \
    "$EXT_SRC/metadata.json" \
    "$EXT_SRC/extension.js" \
    "$EXT_SRC/prefs.js" \
    "$EXT_SRC/stylesheet.css" \
    "$EXT_SRC/schemas/$SCHEMA_ID.gschema.xml"; do
    if [[ ! -f $req_file ]]; then
        printf 'Error: required source file not found: %s\n' "$req_file" >&2
        exit 1
    fi
done

shopt -s nullglob
lib_files=("$EXT_SRC/lib/"*.js)
po_files=("$SCRIPT_DIR/po/"*.po)
shopt -u nullglob

if ((${#lib_files[@]} == 0)); then
    printf 'Error: no JS modules found in %s/lib\n' "$EXT_SRC" >&2
    exit 1
fi

version_name=$(python3 - "$EXT_SRC/metadata.json" <<'PY'
import json
import re
import sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    meta = json.load(fh)
if meta.get("uuid") != "hippocrene@hamza-gouda":
    raise SystemExit("metadata.json uuid mismatch")
ver = meta.get("version-name", "")
if not isinstance(ver, str) or not re.fullmatch(r"[A-Za-z0-9._-]+", ver):
    raise SystemExit(f"Invalid version-name in metadata.json: {ver!r}")
print(ver)
PY
)

epoch=''
if [[ -n ${SOURCE_DATE_EPOCH:-} ]]; then
    if [[ ! $SOURCE_DATE_EPOCH =~ ^[0-9]+$ ]] || ((SOURCE_DATE_EPOCH < 315532800)); then
        printf 'Error: SOURCE_DATE_EPOCH must be an integer >= 315532800 (got: %s).\n' \
            "$SOURCE_DATE_EPOCH" >&2
        exit 1
    fi
    epoch=$SOURCE_DATE_EPOCH
elif command -v git >/dev/null 2>&1 &&
     git -C "$SCRIPT_DIR" rev-parse --verify HEAD >/dev/null 2>&1; then
    epoch=$(git -C "$SCRIPT_DIR" show -s --format=%ct HEAD)
else
    # 2026-01-01T00:00:00Z fallback before the first commit exists.
    epoch=1767225600
fi

stage=''
tmp_zip=''
tmp_sums=''
cleanup() {
    set +e
    if [[ -n $tmp_zip && -e $tmp_zip ]]; then
        rm -f -- "$tmp_zip"
    fi
    if [[ -n $tmp_sums && -e $tmp_sums ]]; then
        rm -f -- "$tmp_sums"
    fi
    if [[ -n $stage && -d $stage ]]; then
        rm -rf -- "${stage:?}"
    fi
}
trap cleanup EXIT

stage=$(mktemp -d)
mkdir -p -- "$stage/lib" "$stage/schemas"
install -m 0644 -- "$EXT_SRC/metadata.json" "$stage/metadata.json"
install -m 0644 -- "$EXT_SRC/extension.js" "$stage/extension.js"
install -m 0644 -- "$EXT_SRC/prefs.js" "$stage/prefs.js"
install -m 0644 -- "$EXT_SRC/stylesheet.css" "$stage/stylesheet.css"
install -m 0644 -- "$SCRIPT_DIR/LICENSE" "$stage/LICENSE"

expected_libs=''
for js_file in "${lib_files[@]}"; do
    base=$(basename -- "$js_file")
    install -m 0644 -- "$js_file" "$stage/lib/$base"
    expected_libs+="lib/$base"$'\n'
done

install -m 0644 -- "$EXT_SRC/schemas/$SCHEMA_ID.gschema.xml" "$stage/schemas/"
# Validate only. GNOME compiles schemas itself when the archive is installed.
glib-compile-schemas --strict --dry-run "$stage/schemas"

if ((${#po_files[@]} > 0)); then
    if ! command -v msgfmt >/dev/null 2>&1; then
        printf 'Error: msgfmt is required to compile translation files in po/.\n' >&2
        exit 1
    fi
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
fi

mkdir -p -- "$out_dir"
out_abs=$(cd -- "$out_dir" && pwd)
archive_name="${UUID}-v${version_name}.shell-extension.zip"
archive_path="$out_abs/$archive_name"

tmp_zip=$(mktemp -- "$out_abs/.package.XXXXXX.zip")
python3 - "$stage" "$tmp_zip" "$epoch" <<'PY'
import os
import sys
import time
import zipfile

stage_dir = sys.argv[1]
zip_path = sys.argv[2]
epoch = int(sys.argv[3])

dt = time.gmtime(epoch)[:6]
entries = []
for root, dirs, files in os.walk(stage_dir):
    dirs.sort()
    for name in sorted(files):
        full = os.path.join(root, name)
        rel = os.path.relpath(full, stage_dir).replace(os.sep, "/")
        entries.append((rel, full))
entries.sort(key=lambda item: item[0])

with zipfile.ZipFile(
    zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
) as zf:
    for rel, full in entries:
        info = zipfile.ZipInfo(filename=rel, date_time=dt)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        with open(full, "rb") as fh:
            zf.writestr(info, fh.read())
PY

verify_archive "$tmp_zip" "$expected_libs"
chmod 0644 -- "$tmp_zip"
mv -f -- "$tmp_zip" "$archive_path"
tmp_zip=''

tmp_sums=$(mktemp -- "$out_abs/.SHA256SUMS.XXXXXX")
(cd -- "$out_abs" && sha256sum -- "$archive_name") > "$tmp_sums"
chmod 0644 -- "$tmp_sums"
mv -f -- "$tmp_sums" "$out_abs/SHA256SUMS"
tmp_sums=''

(cd -- "$out_abs" && sha256sum -c SHA256SUMS)
printf 'Built repeatable archive: %s\n' "$archive_path"
