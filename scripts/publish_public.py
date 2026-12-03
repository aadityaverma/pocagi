#!/usr/bin/env python3
"""Export a sanitised snapshot of a local repo for a public GitHub mirror.

The local repos hold deployment details (origin IP, tailnet hostnames, key
names) that must never be published, and those details also live in git
history. So the public mirror is never a push of local history: it is a fresh
snapshot of the working tree with every sensitive literal replaced, verified
clean, and committed on top of a public base.

The literals themselves are NOT in this file (it is published); they live in
scripts/scrub.local.json, which is gitignored:

    {"replace": [["secret literal", "<placeholder>"], ...],
     "forbid_regex": ["pattern that must not survive", ...]}

Usage:
    publish_public.py SRC_REPO DEST_DIR [--base REV] [--exclude GLOB ...]

  - Files = tracked + untracked-but-not-ignored in SRC_REPO's working tree.
  - With --base, only files that differ from REV are copied (for a fork:
    DEST_DIR is a checkout of REV), and files deleted since REV are removed.
  - Exits non-zero if any forbid_regex matches anything in the exported files.
"""

import argparse
import fnmatch
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout


def file_list(src, base):
    untracked = git(src, "ls-files", "--others", "--exclude-standard").splitlines()
    if base:
        changed, deleted = [], []
        for line in git(src, "diff", "--name-status", "--no-renames", base).splitlines():
            status, path = line.split("\t", 1)
            (deleted if status.startswith("D") else changed).append(path)
        return sorted(set(changed + untracked)), deleted
    return sorted(set(git(src, "ls-files").splitlines() + untracked)), []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dest")
    ap.add_argument("--base")
    ap.add_argument("--exclude", action="append", default=[])
    a = ap.parse_args()

    cfg = json.loads((HERE / "scrub.local.json").read_text())
    pairs = [(old.encode(), new.encode()) for old, new in cfg["replace"]]
    forbid = [re.compile(p.encode()) for p in cfg["forbid_regex"]]

    src, dest = Path(a.src).resolve(), Path(a.dest).resolve()
    files, deleted = file_list(src, a.base)
    files = [f for f in files if not any(fnmatch.fnmatch(f, g) for g in a.exclude)]

    replaced = 0
    for rel in files:
        s = src / rel
        if not s.is_file():
            continue
        data = s.read_bytes()
        for old, new in pairs:
            if old in data:
                replaced += data.count(old)
                data = data.replace(old, new)
        d = dest / rel
        d.parent.mkdir(parents=True, exist_ok=True)
        d.write_bytes(data)
        shutil.copymode(s, d)
    for rel in deleted:
        (dest / rel).unlink(missing_ok=True)

    leaks = []
    for rel in files:
        d = dest / rel
        if d.is_file():
            data = d.read_bytes()
            for rx in forbid:
                for m in rx.finditer(data):
                    leaks.append(f"{rel}: {rx.pattern.decode()}")
    print(f"exported {len(files)} files, removed {len(deleted)}, replaced {replaced} sensitive literal(s)")
    if leaks:
        print("LEAKS FOUND — not safe to publish:", *sorted(set(leaks))[:20], sep="\n  ")
        sys.exit(1)
    print("clean: no forbidden pattern in the export")


if __name__ == "__main__":
    main()
