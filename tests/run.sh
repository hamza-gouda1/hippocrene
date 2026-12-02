#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Runs every tests/*.test.js. Each test gets an empty environment with a private
# home and runtime folder, no display and no route to the real session or
# system bus. The D-Bus test runs on a bus that cannot start any service.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
shell_lib=/usr/lib/gnome-shell

tmp=$(mktemp -d)
cleanup() {
    rm -rf "${tmp:?}"
}
trap cleanup EXIT

home=$tmp/home
run=$tmp/run
mkdir -p "$home" "$run" "$tmp/config" "$tmp/data" "$tmp/cache" "$tmp/state"
chmod 0700 "$run"

# No <servicedir>, <standard_session_servicedirs> or <include>: nothing can be
# started by name on this bus.
cat > "$tmp/bus.conf" <<XML
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=$run/bus</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
XML

base_env=(
    "PATH=/usr/local/bin:/usr/bin:/bin"
    "LANG=C.UTF-8"
    "HOME=$home"
    "XDG_RUNTIME_DIR=$run"
    "XDG_CONFIG_HOME=$tmp/config"
    "XDG_DATA_HOME=$tmp/data"
    "XDG_CACHE_HOME=$tmp/cache"
    "XDG_STATE_HOME=$tmp/state"
    "XDG_DATA_DIRS=/usr/local/share:/usr/share"
    "GIO_USE_VFS=local"
    "GVFS_DISABLE_FUSE=1"
    "GSETTINGS_BACKEND=memory"
    "GIO_USE_VOLUME_MONITOR=unix"
    "DBUS_SYSTEM_BUS_ADDRESS=unix:path=/nonexistent"
    "GI_TYPELIB_PATH=$shell_lib"
    "LD_LIBRARY_PATH=$shell_lib"
)

pass=0
fail=0
for file in "$here"/*.test.js; do
    name=$(basename "$file")
    out=$tmp/out.txt
    status=0
    if [[ $name == mpris.test.js ]]; then
        env -i "${base_env[@]}" "HIPPOCRENE_PRIVATE_BUS=1" \
            timeout 120 dbus-run-session --config-file="$tmp/bus.conf" -- \
            gjs -m "$file" > "$out" 2>&1 || status=$?
    else
        env -i "${base_env[@]}" "DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent" \
            timeout 120 gjs -m "$file" > "$out" 2>&1 || status=$?
    fi
    if ((status == 0)); then
        pass=$((pass + 1))
        printf 'PASS %s  %s\n' "$name" "$(tail -n 1 "$out")"
    else
        fail=$((fail + 1))
        printf 'FAIL %s  (exit %d)\n' "$name" "$status"
        cat "$out"
    fi
done

printf '%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
