#!/usr/bin/env python3
"""MER-612: carry the installed fixes into one upgrade overlay.

Builds `overlay-without-mer370-with-mer418-mer317-mer612` beside MER-376's overlays: the current
`overlay-without-mer370-with-mer418` (29 files), plus MER-317's 6 files (installed 2026-10-09, never carried) and
MER-612's 2 files. Neither addition may overlap the base or each other (asserted). Every patched copy is checked
against its manifest sha. The result must read `patched` on the live dist and `original` on a fresh
`npm pack @paperclipai/server@<version>` extract (passed as argv[1]), or nothing is kept.
"""
import importlib.util
import shutil
import sys
from pathlib import Path

HOME = Path.home()
BASE = HOME / "src/paperclip-mer376/.mer376-artifacts/overlay-without-mer370-with-mer418"
ADDS = {
    "MER-317": HOME / "src/paperclip-mer317/.mer317-artifacts/install",
    "MER-612": HOME / "src/paperclip-mer612/.mer612-artifacts/install",
}
OUT = HOME / "src/paperclip-mer376/.mer376-artifacts/overlay-without-mer370-with-mer418-mer317-mer612"

if len(sys.argv) != 2:
    sys.exit("usage: build_overlay.py <fresh npm dist dir>")
fresh = Path(sys.argv[1])

spec = importlib.util.spec_from_file_location("up", HOME / "agents/paperclip/upgrade.py")
up = importlib.util.module_from_spec(spec)
spec.loader.exec_module(up)

base = up.overlay_manifest(BASE)
out = {p: (o, n, BASE / "patched" / p) for p, (o, n) in base.items()}
counts = {}
for name, d in ADDS.items():
    counts[name] = 0
    for line in (d / "manifest.txt").read_text().splitlines():
        if not line.strip():
            continue
        p, o, n = line.split()
        if p in out:
            sys.exit(f"{name}: {p} already carried; this script only joins disjoint patches")
        if up._sha(fresh / p) != o:
            sys.exit(f"{name}: {p} original {o[:12]} is not npm's bytes")
        out[p] = (o, n, d / "patched" / p)
        counts[name] += 1

if OUT.exists():
    sys.exit(f"{OUT} exists; remove it first")
tmp = OUT.with_name(OUT.name + ".tmp")
shutil.rmtree(tmp, ignore_errors=True)
lines = []
for p in sorted(out):
    o, n, src = out[p]
    if up._sha(src) != n:
        sys.exit(f"{p}: source copy {src} is not sha {n[:12]}")
    dst = tmp / "patched" / p
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    lines.append(f"{p} {o} {n}")
(tmp / "manifest.txt").write_text("\n".join(lines) + "\n")
up.overlay_manifest(tmp)
live = up.overlay_state(tmp, up.launch_dist(up.selected()))
npm = up.overlay_state(tmp, fresh)
if live != "patched" or npm != "original":
    shutil.rmtree(tmp)
    sys.exit(f"combined overlay reads {live} live and {npm} on npm; not kept")
tmp.rename(OUT)
print(f"{OUT}: {len(lines)} files ({len(base)} base, {counts}); live reads patched, fresh npm reads original; "
      f"manifest sha {up._sha(OUT / 'manifest.txt')}")
