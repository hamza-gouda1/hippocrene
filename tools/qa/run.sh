#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Runs a scene from tools/qa/harness/scenes in a headless GNOME Shell.
#
#   tools/qa/run.sh SCENE OUT_DIR
#
# OUT_DIR must be new or empty; old results are never deleted.
#
# The Shell never reaches the real session. It gets its own home, runtime
# folder, session bus and settings. Its system bus has only the fake services in
# mockbus.js. Everything runs in one systemd scope with a memory limit and a
# timeout, and the scope is stopped when the script ends.
#
# HPQA_EGL_VENDOR selects a graphics driver, for example
# /usr/share/glvnd/egl_vendor.d/50_mesa.json

set -euo pipefail

if [[ $# -ne 2 || ! $1 =~ ^[a-z0-9-]+$ ]]; then
    echo "usage: $0 SCENE OUT_DIR" >&2
    exit 2
fi
qa=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$qa/../.." && pwd)
scene=$1
[[ -f $qa/harness/scenes/$scene.js ]] || { echo "no such scene: $scene" >&2; exit 2; }
mkdir -p "$2"
out=$(cd "$2" && pwd)
if [[ -n $(ls -A "$out") ]]; then
    echo "$out is not empty; choose a new folder" >&2
    exit 2
fi

base=$(mktemp -d)
# Socket paths have a short length limit, so this stays near the real one.
run=$(mktemp -d "${XDG_RUNTIME_DIR:?}/hpqa.XXXXXX")
unit="hpqa-$$"
cleanup() {
    systemctl --user stop "$unit.scope" 2>/dev/null || true
    systemctl --user reset-failed "$unit.scope" 2>/dev/null || true
    rm -rf -- "${base:?}" "${run:?}"
}
trap cleanup EXIT

home=$base/home
ext=$home/.local/share/gnome-shell/extensions
mkdir -p "$ext" "$home/.local/share/applications" \
    "$home/.config/glib-2.0/settings" "$home/.cache"
for app_id in org.gnome.Extensions.desktop com.mattjakeman.ExtensionManager.desktop; do
    printf '[Desktop Entry]\nType=Application\nName=Disabled in QA\nHidden=true\n' \
        > "$home/.local/share/applications/$app_id"
done
touch "$home/.local/share/gnome-shell/update-check-46"
if shell_ver=$(gnome-shell --version 2>/dev/null); then
    shell_major=${shell_ver#GNOME Shell }
    shell_major=${shell_major%%.*}
    if [[ $shell_major =~ ^[0-9]+$ ]]; then
        touch "$home/.local/share/gnome-shell/update-check-$shell_major"
    fi
fi
cp -r -- "$qa/harness" "$ext/hippocrene-qa@harness"
cp -r -- "$root/extension/lib" "$ext/hippocrene-qa@harness/lib"
cp -r -- "$root/tests/support" "$ext/hippocrene-qa@harness/support"
if [[ -f $root/extension/metadata.json ]]; then
    cp -r -- "$root/extension" "$ext/hippocrene@hamza-gouda"
    control=$ext/hippocrene-control@harness
    mkdir "$control"
    sed 's/hippocrene-qa@harness/hippocrene-control@harness/' "$qa/harness/metadata.json" \
        > "$control/metadata.json"
    cp -- "$root/extension/stylesheet.css" "$control/"
    echo 'export default class { enable() {} disable() {} }' > "$control/extension.js"
    if [[ -n $(find "$root/extension/schemas" -name '*.gschema.xml' 2>/dev/null) ]]; then
        glib-compile-schemas "$ext/hippocrene@hamza-gouda/schemas"
    fi
fi
if [[ -n ${HPQA_EXTRA_EXTS:-} ]]; then
    IFS=: read -r -a extra_exts <<< "$HPQA_EXTRA_EXTS"
    for src_ext in "${extra_exts[@]}"; do
        [[ -d $src_ext ]] || { echo "no such extension dir: $src_ext" >&2; exit 2; }
        dest_ext=$ext/$(basename -- "$src_ext")
        cp -r -- "$src_ext" "$dest_ext"
        if [[ -d $dest_ext/schemas ]] &&
           [[ -n $(find "$dest_ext/schemas" -name '*.gschema.xml' 2>/dev/null) ]]; then
            glib-compile-schemas "$dest_ext/schemas"
        fi
    done
fi
theme_css=''
if [[ -n ${HPQA_THEME_CSS:-} ]]; then
    [[ -f $HPQA_THEME_CSS ]] || { echo "no such theme css: $HPQA_THEME_CSS" >&2; exit 2; }
    cp -r -- "$(dirname -- "$HPQA_THEME_CSS")" "$base/theme"
    theme_css=$base/theme/$(basename -- "$HPQA_THEME_CSS")
fi
cat > "$home/.config/glib-2.0/settings/keyfile" <<KEYS
[org/gnome/shell]
enabled-extensions=['hippocrene-qa@harness']
disable-user-extensions=false
welcome-dialog-last-shown-version='999'

[org/gnome/system/location]
enabled=false

[org/gnome/shell/weather]
automatic-location=false

[system/proxy]
mode='manual'
ignore-hosts=['localhost', '127.0.0.0/8', '::1']

[system/proxy/http]
host='127.0.0.1'
port=1

[system/proxy/https]
host='127.0.0.1'
port=1

[system/proxy/socks]
host='127.0.0.1'
port=1
KEYS
if [[ -n ${HPQA_KEYFILE:-} ]]; then
    printf '\n%s\n' "$HPQA_KEYFILE" >> "$home/.config/glib-2.0/settings/keyfile"
fi

bus_config() {
    cat <<XML
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=$1</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
XML
}
bus_config "$run/system" > "$base/system.conf"
bus_config "$run/session" > "$base/session.conf"

cat > "$base/inner.sh" <<'INNER'
ulimit -f 131072
wait_for() {
    for _ in $(seq 150); do
        [[ -e $1 ]] && return 0
        sleep 0.1
    done
    echo "timed out waiting for $1" >&2
    return 1
}
dbus-daemon --config-file="$HPQA_BASE/system.conf" --nofork --nopidfile &
wait_for "$XDG_RUNTIME_DIR/system" || exit 3
gjs -m "$HPQA_DIR/mockbus.js" "$HPQA_BASE/ready" > "$HPQA_OUT/services.log" 2>&1 &
wait_for "$HPQA_BASE/ready" || exit 3
monitor_args=()
read -r -a monitor_specs <<< "$HPQA_SIZE"
for spec in "${monitor_specs[@]}"; do
    monitor_args+=(--virtual-monitor "$spec")
done
gnome-shell --headless --wayland --no-x11 --wayland-display=hpqa-0 \
    "${monitor_args[@]}" > "$HPQA_OUT/shell.log" 2>&1 &
shell=$!
while [[ ! -e $HPQA_OUT/DONE ]] && kill -0 "$shell" 2>/dev/null; do
    log_bytes=$(stat -c%s "$HPQA_OUT/shell.log" 2>/dev/null || echo 0)
    if ((log_bytes > 16777216)); then
        echo "shell.log exceeded 16 MiB; stopping runaway shell" >&2
        break
    fi
    sleep 0.3
done
pids=$(jobs -p)
if [[ -n $pids ]]; then
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
fi
wait
INNER

vars=(
    PATH=/usr/bin:/bin HOME="$home" USER=qa LOGNAME=qa LANG="${HPQA_LANG:-en_US.UTF-8}"
    XDG_RUNTIME_DIR="$run" XDG_DATA_DIRS=/usr/share XDG_CONFIG_HOME="$home/.config"
    XDG_DATA_HOME="$home/.local/share" XDG_CACHE_HOME="$home/.cache"
    XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_TYPE=wayland XDG_SESSION_CLASS=user
    XDG_SESSION_ID=c1 GSETTINGS_BACKEND=keyfile GIO_USE_VFS=local
    GVFS_DISABLE_FUSE=1 NO_AT_BRIDGE=1 GTK_A11Y=none
    http_proxy=http://127.0.0.1:1 https_proxy=http://127.0.0.1:1
    all_proxy=socks5://127.0.0.1:1 'no_proxy=localhost,127.0.0.1,::1'
    DBUS_SYSTEM_BUS_ADDRESS="unix:path=$run/system"
    HPQA_BASE="$base" HPQA_DIR="$qa" HPQA_OUT="$out" HPQA_SCENE="$scene"
    HPQA_SIZE="${HPQA_SIZE:-1920x1200}"
    HPQA_THEME_CSS="$theme_css" HPQA_RTL="${HPQA_RTL:-}"
    HPQA_PROBE_FRACTIONAL="${HPQA_PROBE_FRACTIONAL:-}"
)
if [[ -n ${HPQA_EGL_VENDOR:-} ]]; then
    vars+=("__EGL_VENDOR_LIBRARY_FILENAMES=$HPQA_EGL_VENDOR")
fi
if [[ ${HPQA_RTL:-} == 1 ]]; then
    vars+=("CLUTTER_TEXT_DIRECTION=rtl")
fi

systemd-run --user --scope --quiet --unit="$unit" \
    -p MemoryMax="${HPQA_MEMORY:-1500M}" -p MemorySwapMax=0 -- \
    timeout -k 5 "${HPQA_TIMEOUT:-180}" env -i "${vars[@]}" \
    dbus-run-session --config-file="$base/session.conf" -- bash "$base/inner.sh" || true

if [[ ! -f $out/result.json ]]; then
    echo "the scene did not finish, see $out/shell.log" >&2
    exit 1
fi
cat "$out/result.json"
echo
# These come from the Shell itself, so a scene could pass while hiding them.
if grep -E 'JS ERROR|Cogl-.*(WARNING|CRITICAL)|Clutter-CRITICAL|GLib-GObject-CRITICAL|Failed to compile|already disposed|Error while downloading update|Update check failed' "$out/shell.log"; then
    echo "the Shell logged errors" >&2
    exit 1
fi
python3 - "$out/result.json" <<'PY'
import json
import sys

result = json.load(open(sys.argv[1], encoding="utf-8"))
sys.exit(1 if "error" in result or result.get("failed") else 0)
PY
