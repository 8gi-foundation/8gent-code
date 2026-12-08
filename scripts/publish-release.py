#!/usr/bin/env python3
"""publish-release.py - write the five files a release channel is, and verify them by re-reading.

    python3 scripts/publish-release.py --version 0.20.49 --artifacts dist/ --out public/

Produces, under <out>:

    stable                                   one line: 0.20.49
    stable.json                              version + per-platform file/sha256/size
    releases/v0.20.49/<artifact>             the bytes
    releases/v0.20.49/SHA256SUMS             the standard format, so `sha256sum -c` works
    releases/v0.20.49/SHA256SUMS.minisig     the detached signature, if a key is supplied

Then it **re-reads what it wrote** and checks every hash again. Trusting the upload is how a release ships broken: the
interesting failure is a truncated or re-encoded object, and only a read-back sees it.

Uploading is deliberately not built in. Point `--upload-cmd` at rclone/aws/s3cmd, or rsync the directory; the script's job is
to make the files right and prove they are, not to know your bucket.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

# file-name stem -> platform id the updater asks for
PLATFORMS = {
    "linux-x64": "linux-x64",
    "linux-arm64": "linux-arm64",
    "darwin-x64": "darwin-x64",
    "darwin-arm64": "darwin-arm64",
    "windows-x64": "windows-x64",
}
NAME = re.compile(r"8gent-(?P<platform>[a-z0-9]+-[a-z0-9_]+)\.(tar\.gz|zip|exe)$")


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--artifacts", required=True, help="directory holding the built artifacts")
    ap.add_argument("--out", required=True, help="directory to write the channel into")
    ap.add_argument("--signing-key", default=os.environ.get("EIGHT_SIGNING_KEY", ""))
    ap.add_argument("--upload-cmd", default="", help="shell command to sync <out> to the bucket; skipped if empty")
    a = ap.parse_args()

    if not re.fullmatch(r"\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", a.version):
        print(f"  REFUSING: version is not semver: {a.version!r}")
        return 2

    found = {}
    for entry in sorted(os.listdir(a.artifacts)):
        m = NAME.match(entry)
        if not m:
            continue
        plat = m.group("platform")
        if plat not in PLATFORMS:
            print(f"  note: {entry} matches the pattern but {plat} is not a known platform - skipped")
            continue
        found[plat] = entry
    if not found:
        print(f"  REFUSING: no artifacts matching 8gent-<platform>.tar.gz|zip in {a.artifacts}")
        return 2

    rel_dir = os.path.join(a.out, "releases", f"v{a.version}")
    os.makedirs(rel_dir, exist_ok=True)

    artifacts = []
    sums = []
    for plat, entry in found.items():
        src = os.path.join(a.artifacts, entry)
        dst = os.path.join(rel_dir, entry)
        shutil.copyfile(src, dst)
        digest = sha256_of(dst)
        size = os.path.getsize(dst)
        artifacts.append({"platform": plat, "file": entry, "sha256": digest, "size": size})
        sums.append(f"{digest}  {entry}")
        print(f"  {plat:<14} {entry:<32} {size:>10} bytes  {digest[:16]}…")

    with open(os.path.join(a.out, "stable"), "w", encoding="utf-8") as f:
        f.write(f"{a.version}\n")
    with open(os.path.join(a.out, "stable.json"), "w", encoding="utf-8") as f:
        json.dump({"version": a.version, "artifacts": artifacts}, f, indent=2)
        f.write("\n")
    with open(os.path.join(rel_dir, "SHA256SUMS"), "w", encoding="utf-8") as f:
        f.write("\n".join(sums) + "\n")

    signed = False
    if a.signing_key:
        sig = os.path.join(rel_dir, "SHA256SUMS.minisig")
        try:
            subprocess.run(
                ["minisign", "-S", "-s", a.signing_key, "-m", os.path.join(rel_dir, "SHA256SUMS"), "-x", sig],
                check=True,
                capture_output=True,
            )
            signed = True
            print(f"  signed SHA256SUMS with {a.signing_key}")
        except (OSError, subprocess.CalledProcessError) as err:
            print(f"  REFUSING: signing failed: {err}")
            return 3
    else:
        print("  note: no signing key, so SHA256SUMS is unsigned - the updater will refuse a signed-only policy")

    # ---- read back what was written; trusting the write is how a broken release ships
    print("  verifying by re-reading what was written:")
    problems = []
    pointer = open(os.path.join(a.out, "stable"), encoding="utf-8").read().strip()
    if pointer != a.version:
        problems.append(f"stable says {pointer!r}, expected {a.version!r}")
    manifest = json.load(open(os.path.join(a.out, "stable.json"), encoding="utf-8"))
    if manifest["version"] != a.version:
        problems.append(f"stable.json says {manifest['version']!r}, expected {a.version!r}")
    for row in manifest["artifacts"]:
        path = os.path.join(rel_dir, row["file"])
        if not os.path.exists(path):
            problems.append(f"{row['file']} missing from the release directory")
            continue
        actual = sha256_of(path)
        if actual != row["sha256"]:
            problems.append(f"{row['file']} re-read hash {actual[:16]}… != manifest {row['sha256'][:16]}…")
        if os.path.getsize(path) != row["size"]:
            problems.append(f"{row['file']} size {os.path.getsize(path)} != manifest {row['size']}")
    if problems:
        print(f"  FAILED: {len(problems)} problem(s) on read-back")
        for p in problems:
            print(f"    {p}")
        return 1

    print(f"  ok: {len(artifacts)} artifact(s), pointer {a.version}, signed={signed}")
    print(f"  channel root: {a.out}")
    print("  files to upload:")
    for rel in ["stable", "stable.json", f"releases/v{a.version}/SHA256SUMS"] + [
        f"releases/v{a.version}/{row['file']}" for row in artifacts
    ] + ([f"releases/v{a.version}/SHA256SUMS.minisig"] if signed else []):
        print(f"    {rel}")

    if a.upload_cmd:
        print(f"  running: {a.upload_cmd}")
        rc = subprocess.run(a.upload_cmd, shell=True).returncode
        if rc != 0:
            print(f"  REFUSING: upload command exited {rc}; the channel is NOT published")
            return 4
        print("  uploaded")
    else:
        print("  no --upload-cmd: the channel is on disk only, not published")

    return 0


if __name__ == "__main__":
    sys.exit(main())
