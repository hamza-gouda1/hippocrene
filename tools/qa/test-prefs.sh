#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Opens Hippocrene's GTK 4 / Libadwaita preferences inside an isolated
# Broadway display with private HOME, XDG runtime, and keyfile GSettings so
# live user configuration is never read or modified.

set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
smoke=$root/tests/support/prefsSmoke.js

tmp=$(mktemp -d)
broadway_pid=''
cleanup() {
    if [[ -n $broadway_pid ]]; then
        kill "$broadway_pid" 2>/dev/null || true
        wait "$broadway_pid" 2>/dev/null || true
    fi
    rm -rf -- "${tmp:?}"
}
trap cleanup EXIT

home=$tmp/home
run=$tmp/run
cfg=$tmp/config
data=$tmp/data
cache=$tmp/cache
state=$tmp/state
ext=$data/gnome-shell/extensions/hippocrene@hamza-gouda
mkdir -p "$home" "$run" "$cfg/glib-2.0/settings" "$data/gnome-shell/extensions" "$cache" "$state"
chmod 0700 "$run"

cp -r "$root/extension" "$ext"
rm -f -- "$ext/bin/hippocrene-levels"
glib-compile-schemas --strict "$ext/schemas"

reset_keyfile() {
    cat > "$cfg/glib-2.0/settings/keyfile" <<'KEYS'
[org/gnome/desktop/wm/keybindings]
panel-run-dialog=['<Alt>F2']
KEYS
}

# Isolate Broadway on a Unix HTTP socket and unique display slot away from any desktop display.
display_num=57
base_env=(
    "PATH=/usr/local/bin:/usr/bin:/bin"
    "LANG=C.UTF-8"
    "HOME=$home"
    "XDG_RUNTIME_DIR=$run"
    "XDG_CONFIG_HOME=$cfg"
    "XDG_DATA_HOME=$data"
    "XDG_CACHE_HOME=$cache"
    "XDG_STATE_HOME=$state"
    "XDG_DATA_DIRS=/usr/local/share:/usr/share"
    "GIO_USE_VFS=local"
    "GVFS_DISABLE_FUSE=1"
    "GSETTINGS_BACKEND=keyfile"
    "GIO_USE_VOLUME_MONITOR=unix"
    "NO_AT_BRIDGE=1"
    "GTK_A11Y=none"
    "GI_TYPELIB_PATH=/usr/lib/gnome-shell:/usr/lib/gnome-shell/girepository-1.0"
    "LD_LIBRARY_PATH=/usr/lib/gnome-shell"
    "DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent"
    "DBUS_SYSTEM_BUS_ADDRESS=unix:path=/nonexistent"
)

env -i "${base_env[@]}" gtk4-broadwayd --unixsocket="$run/httpd.sock" ":$display_num" \
    > "$tmp/broadway.log" 2>&1 &
broadway_pid=$!

ready=0
for _ in $(seq 50); do
    if [[ -S $run/httpd.sock ]]; then
        ready=1
        break
    fi
    if ! kill -0 "$broadway_pid" 2>/dev/null; then
        break
    fi
    sleep 0.1
done
if ((ready == 0)); then
    echo "gtk4-broadwayd failed to start" >&2
    cat "$tmp/broadway.log" >&2 || true
    exit 1
fi

run_pass() {
    local expect_helper=$1
    local out=$tmp/pass-$expect_helper.log
    reset_keyfile
    if ! env -i "${base_env[@]}" \
        "GDK_BACKEND=broadway" \
        "BROADWAY_DISPLAY=:$display_num" \
        "HP_PREFS_EXT_DIR=$ext" \
        "HP_PREFS_EXPECT_HELPER=$expect_helper" \
        timeout 30 gjs -m "$smoke" > "$out" 2>&1; then
        cat "$out" >&2
        exit 1
    fi
    cat "$out"
    if grep -E 'JS ERROR|Gtk-CRITICAL|Adwaita-CRITICAL|Gdk-CRITICAL|GLib-GObject-CRITICAL|CRITICAL|WARNING' "$out"; then
        echo "unexpected GTK/GJS warning or error in prefs pass $expect_helper" >&2
        exit 1
    fi
}

# Pass 1: helper missing -> info notice shown
run_pass 0

# Pass 2: helper present in temp copy only -> info notice hidden
mkdir -p "$ext/bin"
printf '#!/bin/sh\nexit 0\n' > "$ext/bin/hippocrene-levels"
chmod 0755 "$ext/bin/hippocrene-levels"
run_pass 1
