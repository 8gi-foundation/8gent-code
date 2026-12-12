#!/usr/bin/env python3
"""publish-release.py - write the files a release channel is, and verify them by re-reading.

    python3 scripts/publish-release.py --version 0.20.49 --artifacts dist/ --out public/

Produces, under <out>:

    stable                                   one line: 0.20.49
    stable.json                              version + per-platform file/sha256/size
    releases/v0.20.49/<artifact>             the bytes
    releases/v0.20.49/SHA256SUMS             the standard format, so `sha256sum -c` works
    releases/v0.20.49/SHA256SUMS.minisig     the detached signature, when a key is used
    releases/v0.20.49/release.json           the same manifest, for a pinned EIGHT_VERSION
    install.sh                               the installer, at the channel root
    install.ps1                              the installer, at the channel root

Then it **re-reads what it wrote** and checks every hash again. Trusting the upload is how a release ships broken: the
interesting failure is a truncated or re-encoded object, and only a read-back sees it.

Signing is not optional, and all three key states fail closed (exit 3) rather than advertise a release the clients
refuse: a public key with no secret key, a secret key with no public key, and no key at all. The third read "ship
unsigned, with a notice" until the clients were changed to refuse any channel release they cannot authenticate
(scripts/install.sh, scripts/install.ps1, packages/eight/channel-fetch.ts) - a publisher that advertised one would be
serving an install that nothing installs. The signature is verified against the public key before anything is uploaded.

The two keys are different halves and are named for what they are: `--secret-key-file` is the path to the minisign
SECRET key file, `--public-key-file` (default scripts/release-signing.pub) is the public key the clients embed.
`EIGHT_SIGNING_KEY` is the public key in the installers, so it is never read here.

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
from datetime import datetime, timezone

# file-name stem -> platform id the updater asks for
PLATFORMS = {
    "linux-x64": "linux-x64",
    "linux-arm64": "linux-arm64",
    # A musl Linux is its own platform: the same artifact name on a glibc host is a
    # binary that downloads and then cannot start.
    "linux-musl-x64": "linux-musl-x64",
    "linux-musl-arm64": "linux-musl-arm64",
    "darwin-x64": "darwin-x64",
    "darwin-arm64": "darwin-arm64",
    "windows-x64": "windows-x64",
}
# The names a release actually produces (scripts/build-binaries.ts, and the asset
# list in .github/workflows/release-binaries.yml): raw binaries such as
# 8gent-linux-x64, and 8gent-windows-x64.exe. The channel installer downloads the
# artifact and runs it, so a tarball or a zip cannot be served as a platform's
# artifact: it would be published, and then fail to install.
NAME = re.compile(r"^8gent-(?P<platform>[a-z0-9]+(?:-[a-z0-9_]+)+)(?P<ext>\.exe)?$")

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_public_key(path: str) -> str:
    """The base64 release public key in PATH, or "" when the file carries none.

    scripts/release-signing.pub holds '#' comments above the key; a minisign .pub file
    holds an 'untrusted comment:' line above it. Both are read the same way, and both
    are read the way scripts/release-sign.sh reads them.
    """
    if not path or not os.path.isfile(path):
        return ""
    parts = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith("#") or s.startswith("untrusted comment:"):
                continue
            parts.append(s)
    return "".join("".join(parts).split())


def git_commit() -> str:
    """The commit this release was built from, or "" when git cannot answer.

    Absence is reported, never invented: a manifest naming the wrong commit is worse
    than one naming none, and a field filled with a guess is indistinguishable from
    one somebody checked.
    """
    try:
        r = subprocess.run(
            ["git", "-C", os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "rev-parse", "HEAD"],
            capture_output=True, text=True, timeout=10, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    sha = (r.stdout or "").strip()
    return sha if re.fullmatch(r"[0-9a-f]{40}", sha) else ""


def check_tree(out: str, version: str, repo_root: str) -> list[str]:
    """Re-read the channel on disk and report every problem. An empty list means it is right."""
    problems: list[str] = []
    rel_dir = os.path.join(out, "releases", f"v{version}")

    if not os.path.exists(os.path.join(out, "robots.txt")):
        problems.append("robots.txt is missing")
    stable = os.path.join(out, "stable")
    if not os.path.exists(stable):
        problems.append("stable is missing")
    else:
        with open(stable, encoding="utf-8") as f:
            pointer = f.read().strip()
        if pointer != version:
            problems.append(f"stable says {pointer!r}, expected {version!r}")

    rows: list | None = None
    for name, path in (
        ("stable.json", os.path.join(out, "stable.json")),
        ("release.json", os.path.join(rel_dir, "release.json")),
    ):
        if not os.path.exists(path):
            problems.append(f"{name} is missing")
            continue
        try:
            with open(path, encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError) as err:
            problems.append(f"{name} does not parse: {err}")
            continue
        if manifest.get("version") != version:
            problems.append(f"{name} says {manifest.get('version')!r}, expected {version!r}")
        entries = manifest.get("artifacts")
        if not isinstance(entries, list) or not entries:
            problems.append(f"{name} lists no artifacts")
            continue
        if rows is None:
            rows = entries
        elif entries != rows:
            problems.append(f"{name} does not list the same artifacts as stable.json")
        for row in entries:
            file = row.get("file", "")
            if not file:
                problems.append(f"{name} has an artifact without a file name")
                continue
            artifact = os.path.join(rel_dir, file)
            if not os.path.exists(artifact):
                problems.append(f"{file} missing from the release directory")
                continue
            actual = sha256_of(artifact)
            if actual != row.get("sha256"):
                problems.append(
                    f"{file} re-read hash {actual[:16]}… != manifest {str(row.get('sha256'))[:16]}…"
                )
            if os.path.getsize(artifact) != row.get("size"):
                problems.append(
                    f"{file} size {os.path.getsize(artifact)} != manifest {row.get('size')}"
                )

    sums_path = os.path.join(rel_dir, "SHA256SUMS")
    if not os.path.exists(sums_path):
        problems.append("SHA256SUMS is missing")
    else:
        listed: dict[str, str] = {}
        with open(sums_path, encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) == 2:
                    listed[parts[1].lstrip("*")] = parts[0]
        for row in rows or []:
            file = row.get("file", "")
            if file not in listed:
                problems.append(f"SHA256SUMS does not list {file}")
            elif listed[file] != row.get("sha256"):
                problems.append(
                    f"SHA256SUMS says {listed[file][:16]}… for {file}, the manifest says {str(row.get('sha256'))[:16]}…"
                )

    sig = os.path.join(rel_dir, "SHA256SUMS.minisig")
    if not os.path.exists(sig) or os.path.getsize(sig) == 0:
        problems.append("SHA256SUMS.minisig is missing or empty")

    for name in ("install.sh", "install.ps1"):
        served = os.path.join(out, name)
        source = os.path.join(repo_root, "scripts", name)
        if not os.path.exists(served):
            problems.append(f"{name} is missing from the channel root")
            continue
        if not os.path.exists(source):
            problems.append(f"scripts/{name} is missing from the repository")
            continue
        if sha256_of(served) != sha256_of(source):
            problems.append(f"{name} at the channel root is not the one from scripts/{name}")

    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description="Write a release channel and prove it by re-reading it.")
    ap.add_argument("--version", required=True)
    ap.add_argument("--artifacts", required=True, help="directory holding the built artifacts")
    ap.add_argument("--out", required=True, help="directory to write the channel into")
    ap.add_argument(
        "--repo-root",
        default=REPO_ROOT,
        help="the repository holding scripts/install.sh (default: the repository this script lives in)",
    )
    ap.add_argument(
        "--secret-key-file",
        default=os.environ.get("EIGHT_SECRET_KEY_FILE", ""),
        help="path to the minisign SECRET key file (never the public key)",
    )
    ap.add_argument(
        "--public-key-file",
        default="scripts/release-signing.pub",
        help="path to the minisign public key file, relative to --repo-root (default: scripts/release-signing.pub)",
    )
    ap.add_argument("--upload-cmd", default="", help="shell command to sync <out> to the bucket; skipped if empty")
    ap.add_argument("--commit", default="", help="the commit this release was built from (default: git rev-parse HEAD)")
    ap.add_argument("--built-at", default="", help="ISO-8601 publish time in the manifest (default: now, UTC)")
    ap.add_argument("--allow-republish", action="store_true",
                    help="overwrite an existing version directory; without it a repeated version is refused")
    a = ap.parse_args()

    if not re.fullmatch(r"\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", a.version):
        print(f"  REFUSING: version is not semver: {a.version!r}")
        return 2

    repo_root = os.path.abspath(a.repo_root)
    public_key_path = a.public_key_file
    if not os.path.isabs(public_key_path):
        public_key_path = os.path.join(repo_root, public_key_path)
    public_key = read_public_key(public_key_path)

    secret_key_file = os.path.abspath(a.secret_key_file) if a.secret_key_file else ""
    secret_available = False
    if secret_key_file:
        if not os.path.isfile(secret_key_file):
            print(f"  REFUSING: the secret key file {a.secret_key_file} does not exist")
            return 3
        if os.path.getsize(secret_key_file) == 0:
            print(f"  note: the secret key file {a.secret_key_file} is empty; treating it as no key")
        else:
            secret_available = True

    # Fail closed, the way scripts/release-sign.sh does: a public key with no secret key
    # means the clients would refuse the unsigned checksums; a secret key with no public
    # key means nothing could ever verify the signature.
    if public_key and not secret_available:
        print(
            f"  REFUSING: {a.public_key_file} holds a release key but no secret key was given; "
            "the clients would refuse this release's unsigned SHA256SUMS"
        )
        return 3
    if secret_available and not public_key:
        print(
            f"  REFUSING: a secret key was given but {a.public_key_file} is empty; "
            "add the public key there first"
        )
        return 3

    if not public_key and not secret_available:
        print(
            f"  REFUSING: no release signing key - {a.public_key_file} holds no key and no secret key was given. "
            "The clients refuse a channel release they cannot authenticate, so publishing one would advertise a "
            f"release that nothing installs. Make the key first, put its public half in {a.public_key_file}, and run "
            "this again; nothing was written"
        )
        return 3

    found = {}
    others = []
    for entry in sorted(os.listdir(a.artifacts)):
        m = NAME.match(entry)
        if not m:
            others.append(entry)
            continue
        plat = m.group("platform")
        if plat not in PLATFORMS:
            print(f"  note: {entry} matches the pattern but {plat} is not a known platform - skipped")
            continue
        found[plat] = entry
    if others:
        # A file that is not published is named. A dropped artifact is a release
        # that is missing a platform, and a silent drop is how that happens.
        print(
            f"  note: {len(others)} file(s) in the artifacts directory are not channel artifacts "
            f"and are not published: {', '.join(others)}"
        )
    if not found:
        print(
            f"  REFUSING: no installable artifact in {a.artifacts} - the channel serves the artifact "
            f"itself, so it needs 8gent-<platform> or 8gent-<platform>.exe for one of: "
            f"{', '.join(sorted(PLATFORMS))}"
        )
        return 2

    rel_dir = os.path.join(a.out, "releases", f"v{a.version}")
    # A version path is an artifact identity: an installer that pinned it, a CDN that
    # cached it and an auditor who hashed it all assume the bytes never change. So an
    # overwrite is refused rather than performed, and the refusal names what is there.
    if os.path.isdir(rel_dir) and os.listdir(rel_dir) and not a.allow_republish:
        print(
            f"  REFUSING: {rel_dir} already holds a published {a.version} "
            f"({', '.join(sorted(os.listdir(rel_dir))[:4])}). Bump the version, or pass "
            "--allow-republish deliberately."
        )
        return 2
    artifacts = []
    sums = []
    for plat, entry in found.items():
        src = os.path.join(a.artifacts, entry)
        digest = sha256_of(src)
        size = os.path.getsize(src)
        artifacts.append({"platform": plat, "file": entry, "sha256": digest, "size": size})
        sums.append(f"{digest}  {entry}")

    # One platform cannot be another one's bytes. This is the cheapest lie a channel can
    # tell: a musl row carrying the glibc build downloads, matches its checksum, matches
    # its size, and then cannot start - integrity without correctness, the failure class
    # this channel exists to remove. Measured on this tree (2026-12-12): the glibc and
    # musl builds differ in their ELF interpreter, so identical bytes prove a missing
    # build rather than coincidence. Checked before anything is copied, so a refusal
    # leaves no half-published version directory behind.
    by_digest = {}
    for row in artifacts:
        by_digest.setdefault(row["sha256"], []).append(row["platform"])
    collisions = [(d, sorted(pl)) for d, pl in by_digest.items() if len(pl) > 1]
    if collisions:
        for digest, plats in collisions:
            print(
                f"  REFUSING: {' and '.join(plats)} are the same bytes ({digest[:16]}\u2026). "
                f"One platform cannot be another: a musl row that carries the glibc build "
                f"downloads, verifies, and then cannot start."
            )
        return 2

    # Created only after the checks above: a refusal must leave nothing behind.
    os.makedirs(rel_dir, exist_ok=True)
    for row in artifacts:
        src = os.path.join(a.artifacts, row["file"])
        dst = os.path.join(rel_dir, row["file"])
        shutil.copyfile(src, dst)
        # Re-read what landed: trusting the write is how a truncated release ships.
        if sha256_of(dst) != row["sha256"]:
            print(f"  REFUSING: {row['file']} changed while being copied into {rel_dir}")
            return 2
        print(f"  {row['platform']:<14} {row['file']:<32} {row['size']:>10} bytes  {row['sha256'][:16]}\u2026")

    commit = a.commit or git_commit()
    manifest = {"version": a.version, "artifacts": artifacts}
    if commit:
        manifest["commit"] = commit
    else:
        print("  note: no commit recorded (--commit not given and git could not answer)")
    manifest["built_at"] = a.built_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with open(os.path.join(a.out, "stable"), "w", encoding="utf-8") as f:
        f.write(f"{a.version}\n")
    with open(os.path.join(a.out, "robots.txt"), "w", encoding="utf-8") as f:
        f.write("User-agent: *\nDisallow: /\n")
    with open(os.path.join(a.out, "stable.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    # The manifest of this version alone, for an installer that pins EIGHT_VERSION.
    with open(os.path.join(rel_dir, "release.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    with open(os.path.join(rel_dir, "SHA256SUMS"), "w", encoding="utf-8") as f:
        f.write("\n".join(sums) + "\n")

    # The installers at the channel root: the release note's reinstall line is
    # <base>/install.sh, inside the 8gent folder, not the bucket root.
    for name in ("install.sh", "install.ps1"):
        source = os.path.join(repo_root, "scripts", name)
        if not os.path.isfile(source):
            print(f"  REFUSING: {source} is missing, so the channel would not serve an installer")
            return 3
        shutil.copyfile(source, os.path.join(a.out, name))

    sig = os.path.join(rel_dir, "SHA256SUMS.minisig")
    minisign = os.environ.get("MINISIGN", "minisign")
    try:
        subprocess.run(
            [
                minisign,
                "-S",
                "-s",
                secret_key_file,
                "-m",
                os.path.join(rel_dir, "SHA256SUMS"),
                "-x",
                sig,
                "-t",
                f"8gent v{a.version} SHA256SUMS",
            ],
            check=True,
            capture_output=True,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.CalledProcessError) as err:
        print(f"  REFUSING: signing failed: {err}")
        return 3
    if not os.path.exists(sig) or os.path.getsize(sig) == 0:
        print("  REFUSING: minisign wrote no signature")
        return 3
    # The signature is checked against the very key the clients embed, before
    # anything is uploaded: a signature nobody can verify is not a signature.
    try:
        subprocess.run(
            [
                minisign,
                "-V",
                "-q",
                "-m",
                os.path.join(rel_dir, "SHA256SUMS"),
                "-x",
                sig,
                "-P",
                public_key,
            ],
            check=True,
            capture_output=True,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.CalledProcessError) as err:
        print(
            f"  REFUSING: the signature does not verify against {a.public_key_file}: {err}; "
            "nothing was uploaded"
        )
        return 3
    signed = True
    print(f"  signed SHA256SUMS with {a.secret_key_file}; the signature verifies against {a.public_key_file}")

    # ---- read back what was written; trusting the write is how a broken release ships
    print("  verifying by re-reading what was written:")
    problems = check_tree(a.out, a.version, repo_root)
    if problems:
        print(f"  FAILED: {len(problems)} problem(s) on read-back")
        for p in problems:
            print(f"    {p}")
        return 1

    print(f"  ok: {len(artifacts)} artifact(s), pointer {a.version}, signed")
    print(f"  channel root: {a.out}")
    print("  files to upload:")
    for rel in (
        ["stable", "stable.json", "install.sh", "install.ps1"]
        + [f"releases/v{a.version}/release.json", f"releases/v{a.version}/SHA256SUMS"]
        + [f"releases/v{a.version}/{row['file']}" for row in artifacts]
        + [f"releases/v{a.version}/SHA256SUMS.minisig"]
    ):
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
