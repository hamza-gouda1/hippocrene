#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hamza Gouda
#
# Verifies public repository hygiene, allowlisted top-level entries, SPDX
# headers, ShellCheck, JavaScript/Python syntax, strict GSettings schemas,
# translation catalogs, and GitHub workflow pinning/policy rules.

set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd -- "$SCRIPT_DIR"

if [[ -x ${HOME:-}/.local/bin/shellcheck ]] && ! command -v shellcheck >/dev/null 2>&1; then
    PATH="$HOME/.local/bin:$PATH"
fi

for cmd in git python3 shellcheck node glib-compile-schemas msgfmt msgcmp; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        printf 'Error: required check tool not found on PATH: %s\n' "$cmd" >&2
        exit 1
    fi
done

tmp=$(mktemp -d)
cleanup() {
    rm -rf -- "${tmp:?}"
}
trap cleanup EXIT

files_list="$tmp/files.txt"
git ls-files -z --cached --others --exclude-standard > "$files_list"

python3 - "$files_list" <<'PY'
import pathlib
import re
import sys

files_path = sys.argv[1]
with open(files_path, "rb") as fh:
    raw = fh.read()
entries = [item.decode("utf-8") for item in raw.split(b"\0") if item]
if not entries:
    raise SystemExit("No tracked or unignored files found")

ALLOWED_TOP = {
    "README.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "LICENSE",
    ".gitignore",
    ".github",
    "docs",
    "extension",
    "helper",
    "po",
    "tests",
    "tools",
    "install.sh",
    "uninstall.sh",
}

SPDX_EXTS = {".js", ".rs", ".sh", ".py", ".css", ".xml", ".yml", ".yaml", ".pot", ".po"}
SPDX_NAMES = {"helper/Cargo.toml"}
ARTIFACT_EXTS = {".zip", ".pyc", ".pyo", ".mo"}
HOME_PATH_RE = re.compile(r"/(?:home|Users)/[A-Za-z0-9._-]+/")
KEY_HEADER_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
USES_SHA_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+@[0-9a-f]{40}(?:\s+#.*)?$")

for rel in sorted(entries):
    p = pathlib.Path(rel)
    parts = p.parts
    top = parts[0]
    if top not in ALLOWED_TOP:
        raise SystemExit(f"Disallowed top-level entry: {rel}")

    if any(part.startswith(".") for part in parts):
        if rel != ".gitignore" and top != ".github":
            raise SystemExit(f"Disallowed hidden file or directory: {rel}")

    if (
        rel.startswith(("extension/bin/", "helper/target/", "dist/"))
        or "__pycache__" in parts
        or rel.endswith("gschemas.compiled")
        or p.suffix in ARTIFACT_EXTS
    ):
        raise SystemExit(f"Build artifact must not be checked in: {rel}")

    if not p.is_file():
        raise SystemExit(f"Expected regular file: {rel}")
    size = p.stat().st_size
    if size > 1048576:
        raise SystemExit(f"File exceeds 1 MiB limit ({size} bytes): {rel}")

    if p.suffix == ".png":
        continue

    data = p.read_bytes()
    text = data.decode("utf-8", errors="replace")
    lines = text.splitlines()

    if p.suffix in SPDX_EXTS or rel in SPDX_NAMES:
        head = "\n".join(lines[:5])
        if "SPDX-License-Identifier: GPL-3.0-or-later" not in head:
            raise SystemExit(f"Missing GPL-3.0-or-later SPDX header: {rel}")

    if HOME_PATH_RE.search(text):
        raise SystemExit(f"Personal home path found in {rel}")
    if KEY_HEADER_RE.search(text):
        raise SystemExit(f"Private key marker found in {rel}")

    if top == ".github" and p.suffix in {".yml", ".yaml"}:
        doc = None
        try:
            import yaml  # type: ignore
            doc = yaml.safe_load(text)
        except ModuleNotFoundError:
            pass
        except Exception as exc:
            raise SystemExit(f"Invalid YAML in {rel}: {exc}") from exc

        if len(parts) >= 3 and parts[1] == "workflows":
            if isinstance(doc, dict):
                # PyYAML parses unquoted `on:` as boolean True unless quoted.
                triggers = doc.get("on", doc.get(True))
                if triggers == "pull_request_target" or (
                    isinstance(triggers, (list, dict)) and "pull_request_target" in triggers
                ):
                    raise SystemExit(f"Forbidden trigger pull_request_target in {rel}")
                has_top_perm = isinstance(doc.get("permissions"), dict)
                jobs = doc.get("jobs")
                if not isinstance(jobs, dict) or not jobs:
                    raise SystemExit(f"Workflow has no jobs in {rel}")
                for jname, job in jobs.items():
                    if not isinstance(job, dict):
                        continue
                    if not has_top_perm and not isinstance(job.get("permissions"), dict):
                        raise SystemExit(f"Missing permissions in {rel}:{jname}")
                    if "timeout-minutes" not in job:
                        raise SystemExit(f"Missing timeout-minutes in {rel}:{jname}")
            else:
                if "pull_request_target" in text:
                    raise SystemExit(f"Forbidden trigger pull_request_target in {rel}")
                if "permissions:" not in text:
                    raise SystemExit(f"Missing permissions block in {rel}")
                if "timeout-minutes:" not in text:
                    raise SystemExit(f"Missing timeout-minutes in {rel}")
            for lineno, line in enumerate(lines, 1):
                m = re.match(r"^\s*(?:-\s*)?uses:\s*(\S.*?)\s*$", line)
                if m:
                    spec = m.group(1)
                    if not USES_SHA_RE.match(spec):
                        raise SystemExit(
                            f"Workflow action must be pinned to 40-char SHA ({rel}:{lineno}): {spec}"
                        )

print(f"Repository policy check passed ({len(entries)} files)")
PY

sh_files=()
js_files=()
py_files=()
po_files=()
while IFS= read -r -d '' rel; do
    case "$rel" in
        *.sh) sh_files+=("$rel") ;;
        *.js) js_files+=("$rel") ;;
        *.py) py_files+=("$rel") ;;
        po/*.po) po_files+=("$rel") ;;
    esac
done < "$files_list"

if ((${#sh_files[@]} > 0)); then
    shellcheck -S warning "${sh_files[@]}"
fi

for js_file in "${js_files[@]}"; do
    node --input-type=module --check < "$js_file"
done

if ((${#py_files[@]} > 0)); then
    pycache_dir="$tmp/pycache"
    mkdir -p -- "$pycache_dir"
    PYTHONPYCACHEPREFIX="$pycache_dir" python3 -m py_compile "${py_files[@]}"
fi
python3 -c 'import PIL'

glib-compile-schemas --strict --dry-run extension/schemas

if [[ ! -f po/hippocrene.pot ]]; then
    printf 'Error: missing translation template po/hippocrene.pot\n' >&2
    exit 1
fi
msgfmt --check-format -o "$tmp/pot.mo" -- po/hippocrene.pot
for po_file in "${po_files[@]}"; do
    base=$(basename -- "$po_file" .po)
    msgfmt --check --strict -o "$tmp/$base.mo" -- "$po_file"
    msgcmp -- "$po_file" po/hippocrene.pot
done

printf 'ALL REPOSITORY CHECKS PASSED\n'
