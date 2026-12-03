#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Isolated tests for install.sh, uninstall.sh, and tools/package.sh. Runs inside
# temporary directories (including paths with spaces), uses keyfile GSettings,
# blocks D-Bus activation, never invokes real gnome-extensions, and never runs
# the built helper against live audio.

set -euo pipefail

readonly UUID="hippocrene@hamza-gouda"
readonly SCHEMA_ID="org.gnome.shell.extensions.hippocrene"

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$here/.." && pwd)
orig_home=${HOME:-}

tmp=$(mktemp -d)
active_pgid=''
cleanup() {
    set +e
    if [[ -n $active_pgid ]]; then
        kill -KILL -- "-$active_pgid" 2>/dev/null || true
    fi
    rm -rf -- "${tmp:?}"
}
trap cleanup EXIT

fail() {
    printf 'FAIL: %s\n' "$1" >&2
    exit 1
}

assert_file() {
    [[ -f $1 ]] || fail "expected file: $1"
}

assert_exec() {
    [[ -f $1 && -x $1 ]] || fail "expected executable file: $1"
}

assert_not_exists() {
    [[ ! -e $1 && ! -L $1 ]] || fail "expected path not to exist: $1"
}

assert_elf_magic() {
    local magic
    magic=$(python3 - "$1" <<'PY'
import sys
with open(sys.argv[1], "rb") as fh:
    print(fh.read(4) == b"\x7fELF")
PY
)
    [[ $magic == "True" ]] || fail "expected ELF binary: $1"
}

assert_no_temp_dirs() {
    local dir=$1
    local found
    shopt -s nullglob dotglob
    local items=("$dir"/.hippocrene-*)
    shopt -u nullglob dotglob
    if ((${#items[@]} > 0)); then
        found=$(printf '%s ' "${items[@]}")
        fail "leftover temporary directories in $dir: $found"
    fi
}

# Copy only public project files into a path containing spaces.
repo="$tmp/repo with spaces"
mkdir -p -- "$repo/extension" "$repo/helper" "$repo/tools"
cp -- "$root/install.sh" "$root/uninstall.sh" "$root/LICENSE" "$repo/"
cp -- "$root/extension/metadata.json" "$root/extension/extension.js" \
    "$root/extension/prefs.js" "$root/extension/stylesheet.css" "$repo/extension/"
cp -r -- "$root/extension/lib" "$repo/extension/lib"
mkdir -p -- "$repo/extension/schemas"
cp -- "$root/extension/schemas/$SCHEMA_ID.gschema.xml" "$repo/extension/schemas/"
cp -- "$root/helper/Cargo.toml" "$root/helper/Cargo.lock" "$repo/helper/"
cp -r -- "$root/helper/src" "$repo/helper/src"
cp -- "$root/tools/package.sh" "$repo/tools/"
if [[ -d $root/po ]]; then
    cp -r -- "$root/po" "$repo/po"
fi
chmod 0755 -- "$repo/install.sh" "$repo/uninstall.sh" "$repo/tools/package.sh"

cargo_bin=$(command -v cargo || true)
rustc_bin=$(command -v rustc || true)
if [[ -z $cargo_bin || -z $rustc_bin ]]; then
    fail "cargo and rustc are required to run tests/test-install.sh"
fi
rust_dir=$(dirname -- "$cargo_bin")
rustc_dir=$(dirname -- "$rustc_bin")

rustup_home=${RUSTUP_HOME:-}
if [[ -z $rustup_home && -n $orig_home && -d $orig_home/.rustup ]]; then
    rustup_home="$orig_home/.rustup"
fi
cargo_home="$tmp/cargo-home"
cargo_target="$tmp/cargo target"
mkdir -p -- "$cargo_home" "$cargo_target"

make_case_env() {
    local name=$1
    local cdir="$tmp/$name"
    local home="$cdir/home with spaces"
    local data="$cdir/data with spaces"
    local cfg="$cdir/config with spaces"
    local cache="$cdir/cache with spaces"
    local run="$cdir/run"
    local tripwire_bin="$cdir/tripwire-bin"
    local tripwire_log="$cdir/tripwire.log"
    mkdir -p -- "$home" "$data" "$cfg/glib-2.0/settings" "$cache" "$run" "$tripwire_bin"
    chmod 0700 -- "$run"

    cat > "$tripwire_bin/gnome-extensions" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$tripwire_log"
exit 99
EOF
    chmod 0755 -- "$tripwire_bin/gnome-extensions"

    CASE_DIR=$cdir
    CASE_HOME=$home
    CASE_DATA=$data
    CASE_CFG=$cfg
    CASE_CACHE=$cache
    CASE_RUN=$run
    CASE_TRIPWIRE_BIN=$tripwire_bin
    CASE_TRIPWIRE_LOG=$tripwire_log
    CASE_TARGET="$data/gnome-shell/extensions/$UUID"
}

run_in_env() {
    local custom_path=$1
    shift
    local env_vars=(
        "PATH=$custom_path"
        "LANG=C.UTF-8"
        "HOME=$CASE_HOME"
        "XDG_DATA_HOME=$CASE_DATA"
        "XDG_CONFIG_HOME=$CASE_CFG"
        "XDG_CACHE_HOME=$CASE_CACHE"
        "XDG_RUNTIME_DIR=$CASE_RUN"
        "XDG_DATA_DIRS=/usr/local/share:/usr/share"
        "GIO_USE_VFS=local"
        "GVFS_DISABLE_FUSE=1"
        "GSETTINGS_BACKEND=keyfile"
        "GIO_USE_VOLUME_MONITOR=unix"
        "DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent"
        "DBUS_SYSTEM_BUS_ADDRESS=unix:path=/nonexistent"
        "CARGO_HOME=$cargo_home"
        "CARGO_TARGET_DIR=$cargo_target"
    )
    if [[ -n $rustup_home ]]; then
        env_vars+=("RUSTUP_HOME=$rustup_home")
    fi
    env -i "${env_vars[@]}" "$@"
}

read_setting() {
    local schemadir=$1
    local key=$2
    run_in_env "/usr/bin:/bin" gsettings --schemadir "$schemadir" get "$SCHEMA_ID" "$key"
}

write_setting() {
    local schemadir=$1
    local key=$2
    local val=$3
    run_in_env "/usr/bin:/bin" gsettings --schemadir "$schemadir" set "$SCHEMA_ID" "$key" "$val"
}

make_filtered_bin() {
    local dest=$1
    shift
    local skip=" $* "
    mkdir -p -- "$dest"
    for dir in /usr/bin /bin; do
        [[ -d $dir ]] || continue
        for tool in "$dir"/*; do
            [[ -x $tool && ! -d $tool ]] || continue
            local base
            base=$(basename -- "$tool")
            if [[ $skip == *" $base "* ]]; then
                continue
            fi
            ln -sf -- "$tool" "$dest/$base"
        done
    done
}

# 1. Fresh install with real helper build + paths with spaces.
make_case_env "case1"
full_path="$CASE_TRIPWIRE_BIN:$rust_dir:$rustc_dir:/usr/local/bin:/usr/bin:/bin"
out1="$CASE_DIR/install1.log"
run_in_env "$full_path" "$repo/install.sh" > "$out1" 2>&1
assert_exec "$repo/extension/bin/hippocrene-levels"
assert_elf_magic "$repo/extension/bin/hippocrene-levels"
assert_exec "$CASE_TARGET/bin/hippocrene-levels"
assert_elf_magic "$CASE_TARGET/bin/hippocrene-levels"
assert_file "$CASE_TARGET/metadata.json"
assert_file "$CASE_TARGET/extension.js"
assert_file "$CASE_TARGET/prefs.js"
assert_file "$CASE_TARGET/stylesheet.css"
assert_file "$CASE_TARGET/LICENSE"
assert_file "$CASE_TARGET/lib/notch.js"
assert_file "$CASE_TARGET/schemas/gschemas.compiled"
assert_not_exists "$CASE_TRIPWIRE_LOG"
assert_no_temp_dirs "$CASE_DATA/gnome-shell/extensions"
grep -q "gnome-extensions enable $UUID" "$out1" || fail "missing enable command in install output"
grep -q "gnome-extensions disable mediacontrols" "$out1" || fail "missing Media Controls hint"
printf 'PASS 1: fresh install with helper and spaces\n'

# 2. Idempotent second install keeps user settings intact.
write_setting "$CASE_TARGET/schemas" "motion" "calm"
write_setting "$CASE_TARGET/schemas" "title-width" "180"
run_in_env "$full_path" "$repo/install.sh" > "$CASE_DIR/install2.log" 2>&1
[[ $(read_setting "$CASE_TARGET/schemas" "motion") == "'calm'" ]] || fail "motion lost across reinstall"
[[ $(read_setting "$CASE_TARGET/schemas" "title-width") == "180" ]] || fail "title-width lost across reinstall"
assert_not_exists "$CASE_TRIPWIRE_LOG"
assert_no_temp_dirs "$CASE_DATA/gnome-shell/extensions"
printf 'PASS 2: idempotent reinstall preserves settings\n'

# 3. Install with --no-helper and no cargo/rustc on PATH.
no_rust_bin="$tmp/no-rust-bin"
make_filtered_bin "$no_rust_bin" cargo rustc gnome-extensions
make_case_env "case3"
run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/install.sh" --no-helper > "$CASE_DIR/install-no-helper.log" 2>&1
assert_file "$CASE_TARGET/extension.js"
assert_file "$CASE_TARGET/schemas/gschemas.compiled"
assert_not_exists "$CASE_TARGET/bin/hippocrene-levels"
assert_not_exists "$CASE_TRIPWIRE_LOG"
printf 'PASS 3: install --no-helper without cargo/rustc\n'

# 4. Missing required tools preserve existing installation.
printf 'keep-me\n' > "$CASE_TARGET/SENTINEL"
set +e
run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/install.sh" > "$CASE_DIR/missing-cargo.log" 2>&1
rc=$?
set -e
((rc != 0)) || fail "install.sh should fail when cargo is missing without --no-helper"
grep -q -- '--no-helper' "$CASE_DIR/missing-cargo.log" || fail "missing --no-helper hint when cargo absent"
assert_file "$CASE_TARGET/SENTINEL"

no_schema_bin="$tmp/no-schema-bin"
make_filtered_bin "$no_schema_bin" glib-compile-schemas gnome-extensions
set +e
run_in_env "$CASE_TRIPWIRE_BIN:$no_schema_bin" "$repo/install.sh" --no-helper > "$CASE_DIR/missing-schema.log" 2>&1
rc=$?
set -e
((rc != 0)) || fail "install.sh should fail when glib-compile-schemas is missing"
assert_file "$CASE_TARGET/SENTINEL"
assert_no_temp_dirs "$CASE_DATA/gnome-shell/extensions"
printf 'PASS 4: missing tools fail before altering install\n'

# 5. Reject sudo.
set +e
run_in_env "$full_path" env SUDO_USER=owner "$repo/install.sh" --no-helper > "$CASE_DIR/sudo-install.log" 2>&1
rc=$?
set -e
((rc != 0)) || fail "install.sh must reject SUDO_USER"
set +e
run_in_env "$full_path" env SUDO_USER=owner "$repo/uninstall.sh" > "$CASE_DIR/sudo-uninstall.log" 2>&1
rc=$?
set -e
((rc != 0)) || fail "uninstall.sh must reject SUDO_USER"
assert_file "$CASE_TARGET/SENTINEL"
printf 'PASS 5: rejects SUDO_USER without touching install\n'

# 6. Failed cargo build preserves previous installation and binary.
fail_cargo_bin="$tmp/fail-cargo-bin"
mkdir -p -- "$fail_cargo_bin"
cat > "$fail_cargo_bin/cargo" <<'EOF'
#!/usr/bin/env bash
echo "simulated build failure" >&2
exit 1
EOF
cat > "$fail_cargo_bin/rustc" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod 0755 -- "$fail_cargo_bin/cargo" "$fail_cargo_bin/rustc"

prev_sum=$(sha256sum "$repo/extension/bin/hippocrene-levels" | awk '{print $1}')
set +e
run_in_env "$CASE_TRIPWIRE_BIN:$fail_cargo_bin:/usr/bin:/bin" "$repo/install.sh" > "$CASE_DIR/fail-build.log" 2>&1
rc=$?
set -e
((rc != 0)) || fail "install.sh should fail on cargo error"
assert_file "$CASE_TARGET/SENTINEL"
assert_no_temp_dirs "$CASE_DATA/gnome-shell/extensions"
after_sum=$(sha256sum "$repo/extension/bin/hippocrene-levels" | awk '{print $1}')
[[ $prev_sum == "$after_sum" ]] || fail "failed build modified extension/bin/hippocrene-levels"
printf 'PASS 6: failed build leaves existing installation intact\n'

# 7a. Interruption (SIGINT) during cargo leaves target and temp dirs clean.
sig_cargo_bin="$tmp/sig-cargo-bin"
mkdir -p -- "$sig_cargo_bin"
cat > "$sig_cargo_bin/cargo" <<'EOF'
#!/usr/bin/env bash
touch "${HP_WAIT_MARKER:?}"
sleep 30
EOF
cat > "$sig_cargo_bin/rustc" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod 0755 -- "$sig_cargo_bin/cargo" "$sig_cargo_bin/rustc"

marker1="$CASE_DIR/cargo-started"
rm -f -- "$marker1"
setsid env -i \
    PATH="$CASE_TRIPWIRE_BIN:$sig_cargo_bin:/usr/bin:/bin" \
    LANG="C.UTF-8" \
    HOME="$CASE_HOME" \
    XDG_DATA_HOME="$CASE_DATA" \
    XDG_CONFIG_HOME="$CASE_CFG" \
    XDG_CACHE_HOME="$CASE_CACHE" \
    XDG_RUNTIME_DIR="$CASE_RUN" \
    GIO_USE_VFS=local \
    GVFS_DISABLE_FUSE=1 \
    GSETTINGS_BACKEND=keyfile \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent" \
    DBUS_SYSTEM_BUS_ADDRESS="unix:path=/nonexistent" \
    HP_WAIT_MARKER="$marker1" \
    "$repo/install.sh" > "$CASE_DIR/sigint.log" 2>&1 &
pid1=$!
active_pgid=$pid1
for _ in $(seq 50); do
    [[ -f $marker1 ]] && break
    sleep 0.05
done
[[ -f $marker1 ]] || fail "timed out waiting for mock cargo start"
kill -INT -- "-$pid1"
set +e
wait "$pid1"
rc=$?
set -e
active_pgid=''
((rc != 0)) || fail "SIGINT install should exit non-zero"
assert_file "$CASE_TARGET/SENTINEL"
assert_no_temp_dirs "$CASE_DATA/gnome-shell/extensions"

# 7b. Interruption (SIGTERM) during glib-compile-schemas after staging dir exists cleans staging dir.
sig_schema_bin="$tmp/sig-schema-bin"
mkdir -p -- "$sig_schema_bin"
cat > "$sig_schema_bin/glib-compile-schemas" <<'EOF'
#!/usr/bin/env bash
touch "${HP_WAIT_MARKER:?}"
sleep 30
EOF
chmod 0755 -- "$sig_schema_bin/glib-compile-schemas"

marker2="$CASE_DIR/schema-started"
rm -f -- "$marker2"
setsid env -i \
    PATH="$CASE_TRIPWIRE_BIN:$sig_schema_bin:/usr/bin:/bin" \
    LANG="C.UTF-8" \
    HOME="$CASE_HOME" \
    XDG_DATA_HOME="$CASE_DATA" \
    XDG_CONFIG_HOME="$CASE_CFG" \
    XDG_CACHE_HOME="$CASE_CACHE" \
    XDG_RUNTIME_DIR="$CASE_RUN" \
    GIO_USE_VFS=local \
    GVFS_DISABLE_FUSE=1 \
    GSETTINGS_BACKEND=keyfile \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent" \
    DBUS_SYSTEM_BUS_ADDRESS="unix:path=/nonexistent" \
    HP_WAIT_MARKER="$marker2" \
    "$repo/install.sh" --no-helper > "$CASE_DIR/sigterm.log" 2>&1 &
pid2=$!
active_pgid=$pid2
for _ in $(seq 50); do
    [[ -f $marker2 ]] && break
    sleep 0.05
done
[[ -f $marker2 ]] || fail "timed out waiting for mock glib-compile-schemas start"
kill -TERM -- "-$pid2"
set +e
wait "$pid2"
rc=$?
set -e
active_pgid=''
((rc != 0)) || fail "SIGTERM install should exit non-zero"
assert_file "$CASE_TARGET/SENTINEL"
assert_no_temp_dirs "$CASE_DATA/gnome-shell/extensions"
printf 'PASS 7: SIGINT and SIGTERM leave target intact and remove staging dirs\n'

# 8. Uninstall idempotency and --remove-settings behavior.
make_case_env "case8"
run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/install.sh" --no-helper > "$CASE_DIR/install.log" 2>&1
write_setting "$CASE_TARGET/schemas" "motion" "calm"
write_setting "$CASE_TARGET/schemas" "title-width" "180"

run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/uninstall.sh" > "$CASE_DIR/uninstall1.log" 2>&1
assert_not_exists "$CASE_TARGET"
grep -q "gnome-extensions disable $UUID" "$CASE_DIR/uninstall1.log" || fail "missing disable command in uninstall output"

# Second uninstall succeeds cleanly.
run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/uninstall.sh" > "$CASE_DIR/uninstall2.log" 2>&1

# Compile schema to verify settings were preserved, then reset via --remove-settings while uninstalled.
verify_schema="$CASE_DIR/verify-schema"
mkdir -p -- "$verify_schema"
cp -- "$repo/extension/schemas/$SCHEMA_ID.gschema.xml" "$verify_schema/"
glib-compile-schemas --strict "$verify_schema"
[[ $(read_setting "$verify_schema" "motion") == "'calm'" ]] || fail "default uninstall removed settings"
[[ $(read_setting "$verify_schema" "title-width") == "180" ]] || fail "default uninstall removed title-width"

run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/uninstall.sh" --remove-settings > "$CASE_DIR/uninstall-reset-uninstalled.log" 2>&1
[[ $(read_setting "$verify_schema" "motion") == "'full'" ]] || fail "--remove-settings failed when already uninstalled"
[[ $(read_setting "$verify_schema" "title-width") == "148" ]] || fail "--remove-settings failed on title-width"

# Reinstall, modify settings, then uninstall --remove-settings while installed.
run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/install.sh" --no-helper > "$CASE_DIR/reinstall.log" 2>&1
write_setting "$CASE_TARGET/schemas" "motion" "calm"
run_in_env "$CASE_TRIPWIRE_BIN:$no_rust_bin" "$repo/uninstall.sh" --remove-settings > "$CASE_DIR/uninstall-reset-installed.log" 2>&1
assert_not_exists "$CASE_TARGET"
[[ $(read_setting "$verify_schema" "motion") == "'full'" ]] || fail "--remove-settings failed when installed"
assert_not_exists "$CASE_TRIPWIRE_LOG"
printf 'PASS 8: uninstall idempotency and --remove-settings\n'

# 9. Repeatable archive packaging and negative verification.
pkg1="$tmp/pkg1"
pkg2="$tmp/pkg2"
run_in_env "/usr/bin:/bin" "$repo/tools/package.sh" --out-dir "$pkg1" > "$tmp/pkg1.log" 2>&1
sleep 1
run_in_env "/usr/bin:/bin" "$repo/tools/package.sh" --out-dir "$pkg2" > "$tmp/pkg2.log" 2>&1

zip1=$(find "$pkg1" -maxdepth 1 -name '*.shell-extension.zip' | head -n 1)
zip2=$(find "$pkg2" -maxdepth 1 -name '*.shell-extension.zip' | head -n 1)
[[ -n $zip1 && -n $zip2 ]] || fail "package.sh did not create zip archive"
cmp -s -- "$zip1" "$zip2" || fail "package.sh archive is not repeatable"
cmp -s -- "$pkg1/SHA256SUMS" "$pkg2/SHA256SUMS" || fail "SHA256SUMS is not repeatable"

extract_dir="$tmp/extracted"
mkdir -p -- "$extract_dir"
unzip -q -- "$zip1" -d "$extract_dir"
assert_not_exists "$extract_dir/bin"
assert_file "$extract_dir/schemas/org.gnome.shell.extensions.hippocrene.gschema.xml"
[[ ! -e $extract_dir/schemas/gschemas.compiled ]] ||
    fail "release archive ships compiled schemas"
for js_file in "$extract_dir/extension.js" "$extract_dir/prefs.js" "$extract_dir/lib/"*.js; do
    node --input-type=module --check < "$js_file" || fail "syntax check failed for $js_file"
done

# Negative tests: archive with bin/hippocrene-levels, notes/extra.txt, or newline filename must be rejected.
bad_zip_bin="$tmp/bad-bin.zip"
bad_zip_extra="$tmp/bad-extra.zip"
bad_zip_nl="$tmp/bad-nl.zip"
bad_zip_schema="$tmp/bad-schema.zip"
cp -- "$zip1" "$bad_zip_bin"
cp -- "$zip1" "$bad_zip_extra"
cp -- "$zip1" "$bad_zip_nl"
cp -- "$zip1" "$bad_zip_schema"
python3 - "$bad_zip_bin" "$bad_zip_extra" "$bad_zip_nl" "$bad_zip_schema" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1], "a") as zf:
    zf.writestr("bin/hippocrene-levels", b"ELF")
with zipfile.ZipFile(sys.argv[2], "a") as zf:
    zf.writestr("notes/extra.txt", b"extra")
with zipfile.ZipFile(sys.argv[3], "a") as zf:
    zf.writestr("lib/evil.js\n", b"// bad")
with zipfile.ZipFile(sys.argv[4], "a") as zf:
    zf.writestr("schemas/gschemas.compiled", b"GVariant")
PY

for bad_zip in "$bad_zip_bin" "$bad_zip_extra" "$bad_zip_nl" "$bad_zip_schema"; do
    set +e
    run_in_env "/usr/bin:/bin" "$repo/tools/package.sh" --verify "$bad_zip" > /dev/null 2>&1
    rc=$?
    set -e
    ((rc != 0)) || fail "package.sh --verify accepted invalid archive: $bad_zip"
done
printf 'PASS 9: repeatable archive and strict allowlist verification\n'

printf 'ALL 9 INSTALL AND PACKAGING CHECKS PASSED\n'
