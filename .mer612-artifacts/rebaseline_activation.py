#!/usr/bin/env python3
"""MER-612: re-baseline the MER-376 activation record after the reviewed MER-612 carried patch was installed.

review-wakes-check.py applies only while the launched dist's byte digest equals the activation record's. The MER-612
install (Riley's go f383e54c, live 2026-10-11 02:37 CDT) changed 2 dist files on that same launch, so the check went
`not_applicable`. Copied from MER-317's script; it also requires MER-317's and MER-612's install sets to read all
patched, and points the record at the combined overlay that carries MER-376 + MER-418 + MER-317 + MER-612.
This keeps the activation (version, launch, notBefore, accepted wakes, issue) and moves only the digest and overlay
sha, and only when: the selection still launches the recorded target at the recorded version, a server runs, and the
combined overlay reads `patched` on that dist. The previous values go into `amendments`.
"""
import datetime as dt
import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

HOME = Path.home()
OVERLAY = HOME / "src/paperclip-mer376/.mer376-artifacts/overlay-without-mer370-with-mer418-mer317-mer612"
INSTALLERS = [
    HOME / "src/paperclip-mer317/.mer317-artifacts/install/deploy.py",
    HOME / "src/paperclip-mer612/.mer612-artifacts/install/deploy.py",
]

spec = importlib.util.spec_from_file_location("up", HOME / "agents/paperclip/upgrade.py")
up = importlib.util.module_from_spec(spec)
spec.loader.exec_module(up)

rec = json.loads(up.ACTIVATION.read_text())
sel = up.selected()
if sel["launch"] != rec["launch"]:
    sys.exit(f"selection launches {sel['launch']}, not the activated {rec['launch']}")
ver = json.loads((Path(sel["launch"]) / "node_modules/@paperclipai/server/package.json").read_text())["version"]
if ver != rec["version"]:
    sys.exit(f"launched payload is {ver}, not {rec['version']}")
if not up.server_pids():
    sys.exit("no Paperclip server running")
dist = up.launch_dist(sel)
st = up.overlay_state(OVERLAY, dist)
if st != "patched":
    sys.exit(f"combined overlay reads {st} on the launched dist")
for inst in INSTALLERS:
    chk = subprocess.run([sys.executable, str(inst), "--check"], capture_output=True, text=True)
    if "already all patched" not in chk.stdout + chk.stderr:
        sys.exit(f"{inst} install set does not read all patched: {(chk.stdout + chk.stderr).strip()[-200:]}")
digest = up.tree_digest(dist)
msha = up._sha(OVERLAY / "manifest.txt")
if digest == rec["distDigest"]:
    sys.exit("digest unchanged; nothing to do")
shutil.copy2(up.ACTIVATION, up.ACTIVATION.with_name(up.ACTIVATION.name + ".pre-mer612"))
rec.setdefault("amendments", []).append({
    "issue": "MER-612", "at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
    "why": "reviewed carried patch (Vasco, MER-615) installed on this launch by deploy.py, Riley's go f383e54c 2026-10-11 00:11Z",
    "fromDistDigest": rec["distDigest"], "fromOverlayManifestSha256": rec.get("overlayManifestSha256"),
    "overlay": str(OVERLAY)})
rec["distDigest"] = digest
rec["overlayManifestSha256"] = msha
up.write_activation(rec)
print(f"activation re-baselined: dist {digest[:12]}, overlay {msha[:12]}")
