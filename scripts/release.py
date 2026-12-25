#!/usr/bin/env python3
"""release.py - the one command: publish a release, then prove the channel serves it.

    python3 scripts/release.py 0.20.49 --artifacts dist/ --base https://downloads.8gi.org/8gent

One command, because the steps only work in one order and a runbook cannot refuse. It checks what it can
check locally in a second, then runs scripts/publish-release.py (which signs, re-reads what it wrote and
uploads), then reads the channel back over HTTPS and compares every served byte with the local one. A
release that is not served is not released.

Preconditions, all refused before anything is written:

  the version is semver                         the signing key exists in scripts/release-signing.pub
  the packed program was installed and started  dist/pack-smoke.json, which scripts/pack-smoke.ts writes when
                                                 every check passed, names this version and this commit
  the secret key file is set and not empty      the working tree is clean (a dirty tree means the
                                                 recorded commit does not describe the bytes)
  --base is https (or http on 127.0.0.1, for tests)
  no file to upload is marked to stay off GitHub  no commit in this release that GitHub does not have yet
                                                 holds such a file (scripts/private-file-guard.py). A release
                                                 whose commits stay home says so with --channel-only

Exit codes: 0 released and verified · 2 precondition refused, nothing published · 3 the publisher
refused, nothing uploaded · 4 the channel does not serve what was published.

--dry-run runs the publisher into --out with no upload and skips the wire check: it proves the local
half (signing, read-back, the files) without touching the channel.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
# Importing the publisher to reuse its key reader and its hash must not write a __pycache__
# into scripts/ - the release check would then see a tree only this script had changed.
sys.dont_write_bytecode = True
SEMVER = re.compile(r"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$")
LOCAL_BASE = re.compile(r"^http://127\.0\.0\.1(:\d+)?(/|$)")


def load_publisher(repo_root: str):
    """The publisher itself, not a copy of its rules: one reader for the key, one hash."""
    path = os.path.join(repo_root, "scripts", "publish-release.py")
    spec = importlib.util.spec_from_file_location("publish_release", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def not_started(repo_root: str, version: str) -> str:
    """Why this commit does not count as installed and started, or "" when it does.

    pack-smoke.ts installs the packed program in an empty folder and uses it. It writes this file
    only when every check passed."""
    try:
        with open(os.path.join(repo_root, "dist", "pack-smoke.json"), encoding="utf-8") as f:
            seen = json.load(f)
        if not isinstance(seen, dict):
            raise ValueError
    except (OSError, ValueError):
        return "nobody installed this release and started it (no dist/pack-smoke.json)."
    head = subprocess.run(["git", "-C", repo_root, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    if not head or seen.get("version") != version or seen.get("commit") != head or seen.get("clean") is not True:
        return "the package that was installed and started is not this one (dist/pack-smoke.json names another)."
    return ""


def digest_of_url(url: str, timeout: int = 60):
    """(sha256, size) of what the channel serves, streamed: an artifact can be 125 MB."""
    h = hashlib.sha256()
    size = 0
    with urllib.request.urlopen(url, timeout=timeout) as r:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def fetch(url: str, timeout: int = 30) -> bytes:
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read()


def main() -> int:
    ap = argparse.ArgumentParser(
        description="publish a release, then prove the channel serves it",
        epilog="exit: 0 released and verified, 2 precondition refused, 3 publisher refused, 4 not served",
    )
    ap.add_argument("version", help="the version to publish, e.g. 0.20.49")
    ap.add_argument("--artifacts", required=True, help="the directory holding 8gent-<platform> files")
    ap.add_argument("--base", required=True, help="the channel base, e.g. https://downloads.8gi.org/8gent")
    ap.add_argument("--out", default="", help="the channel tree on disk (default: <repo-root>/public)")
    ap.add_argument("--upload-cmd", default="", help="shell command that syncs <out> to the bucket")
    ap.add_argument(
        "--secret-key-file",
        default=os.environ.get("MINISIGN_SECRET_KEY_FILE", ""),
        help="the minisign secret key file (default: $MINISIGN_SECRET_KEY_FILE)",
    )
    ap.add_argument("--repo-root", default=os.path.dirname(HERE), help="the repository to read scripts/ from")
    ap.add_argument("--allow-dirty", action="store_true", help="publish from a dirty tree (the commit will not match)")
    ap.add_argument(
        "--channel-only",
        action="store_true",
        help="these commits will not be pushed to GitHub, so do not check their history (the files are still checked)",
    )
    ap.add_argument("--dry-run", action="store_true", help="publish locally, upload nothing, check no wire")
    a = ap.parse_args()

    repo_root = os.path.abspath(a.repo_root)
    out = os.path.abspath(a.out) if a.out else os.path.join(repo_root, "public")
    base = a.base.rstrip("/")

    # ---- preconditions: a second each, and every one of them a refusal this release would otherwise reach in public
    if not SEMVER.fullmatch(a.version):
        print(f"  REFUSING: {a.version!r} is not semver")
        return 2
    if not (base.startswith("https://") or LOCAL_BASE.match(base)):
        print(f"  REFUSING: --base must be https (or http on 127.0.0.1 for tests): {a.base!r}")
        return 2
    if not a.allow_dirty:
        st = subprocess.run(["git", "-C", repo_root, "status", "--porcelain"], capture_output=True, text=True)
        if st.returncode == 0 and st.stdout.strip():
            print(
                "  REFUSING: the working tree has uncommitted changes, so the commit the manifest records would "
                "not describe the bytes. Commit first, or pass --allow-dirty; nothing was published"
            )
            return 2
    reason = not_started(repo_root, a.version)
    if reason:
        print(f"  REFUSING: {reason} Run `bun scripts/pack-smoke.ts` on this commit first; nothing was published")
        return 2
    try:
        publisher = load_publisher(repo_root)
    except (RuntimeError, OSError, ImportError) as err:
        print(f"  REFUSING: {err}; nothing was published")
        return 2
    pub_key = publisher.read_public_key(os.path.join(repo_root, "scripts", "release-signing.pub"))
    if not pub_key:
        print(
            "  REFUSING: scripts/release-signing.pub holds no release key, and every client refuses a channel "
            "release it cannot authenticate. Put the key there first (scripts/apply-release-key.sh does all four "
            "copies); nothing was published"
        )
        return 2
    secret = os.path.abspath(a.secret_key_file) if a.secret_key_file else ""
    if not secret or not os.path.isfile(secret) or os.path.getsize(secret) == 0:
        print(
            "  REFUSING: no minisign secret key file (--secret-key-file or $MINISIGN_SECRET_KEY_FILE); "
            "nothing was published"
        )
        return 2
    if not os.path.isdir(a.artifacts):
        print(f"  REFUSING: the artifacts directory {a.artifacts} does not exist")
        return 2

    # ---- nothing marked to stay off GitHub: not in the files, not in the commits. The check is the hook's own.
    guard = [sys.executable, os.path.join(HERE, "private-file-guard.py")]
    installers = [os.path.join(repo_root, "scripts", n) for n in ("install.sh", "install.ps1")]
    checks = [["files", os.path.abspath(a.artifacts), *installers]]
    if not a.channel_only:
        listed = subprocess.run(["git", "-C", repo_root, "remote", "-v"], capture_output=True, text=True)
        rows = [line.split() for line in listed.stdout.splitlines()]
        public = sorted({r[1] for r in rows if "github" in r[1].lower()})
        checks += [["check", url, "HEAD"] for url in public]
        # An ssh nickname does not say "github", so every remote that was not checked is named.
        skipped = sorted({ascii(r[0]) for r in rows if r[1] not in public})
        if not public:
            print("  note: no GitHub remote in this clone, so only the files were checked, not the commits")
        if skipped:
            print(f"  note: the commits were not checked for: {', '.join(skipped)}. If one of these is GitHub, run "
                  "private-file-guard.py check <its name> HEAD first")
    for check in checks:
        if subprocess.run([*guard, *check], cwd=repo_root).returncode != 0:
            print(
                "  REFUSING: a file marked to stay off GitHub would go out with this release, or that could not be "
                "checked. If only the commits are refused and they stay home, pass --channel-only; nothing was published"
            )
            return 2

    # ---- the publisher: signs, re-reads what it wrote, uploads. Its exit code is its own contract.
    cmd = [
        sys.executable,
        os.path.join(repo_root, "scripts", "publish-release.py"),
        "--version", a.version,
        "--artifacts", os.path.abspath(a.artifacts),
        "--out", out,
        "--repo-root", repo_root,
        "--secret-key-file", secret,
    ]
    if a.upload_cmd:
        cmd += ["--upload-cmd", a.upload_cmd]
    print(f"  publishing {a.version} into {out}")
    rc = subprocess.run(cmd).returncode
    if rc != 0:
        print(f"  REFUSING: the publisher exited {rc}; nothing was published")
        return 3

    if a.dry_run:
        print(f"  dry run: {a.version} is written and signed under {out}; nothing was uploaded and nothing was checked over the wire")
        return 0

    # ---- the wire: the channel must serve what the publisher wrote, byte for byte
    print(f"  verifying {base} serves what was written:")
    problems: list[str] = []

    def get(path: str) -> bytes:
        return fetch(f"{base}{path}")

    try:
        pointer = get("/stable").decode("utf-8", "replace").strip()
    except (urllib.error.URLError, OSError) as err:
        print(f"  REFUSING: {base}/stable did not answer: {err}")
        return 4
    if pointer != a.version:
        problems.append(f"/stable says {pointer!r}, expected {a.version!r}")
    else:
        print(f"  ok  /stable names {a.version}")

    manifest = None
    try:
        manifest = json.loads(get("/stable.json"))
    except (urllib.error.URLError, OSError, ValueError) as err:
        problems.append(f"/stable.json did not answer with a manifest: {err}")
    if manifest:
        if manifest.get("version") != a.version:
            problems.append(f"/stable.json says {manifest.get('version')!r}, expected {a.version!r}")
        rows = manifest.get("artifacts") or []
        for row in rows:
            path = f"/releases/v{a.version}/{row.get('file')}"
            try:
                sha, size = digest_of_url(f"{base}{path}")
            except (urllib.error.URLError, OSError) as err:
                problems.append(f"{path} did not answer: {err}")
                continue
            if sha != row.get("sha256") or size != row.get("size"):
                problems.append(
                    f"{path} serves {sha[:16]}… {size} bytes, the manifest says "
                    f"{str(row.get('sha256'))[:16]}… {row.get('size')} bytes"
                )
            else:
                print(f"  ok  {row.get('file')} matches the manifest ({size} bytes)")
        if rows:
            print(f"  ok  /stable.json, {len(rows)} artifact(s)")

    local_sig = os.path.join(out, "releases", f"v{a.version}", "SHA256SUMS.minisig")
    if os.path.isfile(local_sig):
        try:
            served = get(f"/releases/v{a.version}/SHA256SUMS.minisig")
        except (urllib.error.URLError, OSError) as err:
            problems.append(f"the signature did not answer: {err}")
            served = b""
        if served and served != open(local_sig, "rb").read():
            problems.append("the served SHA256SUMS.minisig is not the one that was signed")
        elif served:
            print("  ok  the signature is served, byte for byte")

    for name in ("install.sh", "install.ps1"):
        local = os.path.join(repo_root, "scripts", name)
        try:
            served = get(f"/{name}")
        except (urllib.error.URLError, OSError) as err:
            problems.append(f"/{name} did not answer: {err}")
            continue
        if served != open(local, "rb").read():
            problems.append(f"/{name} is not the installer in scripts/{name}")
        else:
            print(f"  ok  /{name} is the one in scripts/")

    if problems:
        print(f"  FAILED: {len(problems)} problem(s) on the wire - the channel is NOT released")
        for p in problems:
            print(f"    {p}")
        return 4
    print(f"  released {a.version}: pointer, manifest, {len((manifest or {}).get('artifacts') or [])} artifact(s), signature and installers all served")
    return 0


if __name__ == "__main__":
    sys.exit(main())
