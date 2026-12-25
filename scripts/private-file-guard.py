#!/usr/bin/env python3
"""private-file-guard: refuse to send GitHub a commit that holds a file marked to stay off it.

    private-file-guard.py check <remote or URL> <branch, tag or commit>...
    private-file-guard.py files <file or folder>...
    private-file-guard.py install [--private-host <host>]...

A file is marked when it says, anywhere in it, "not for", "not for public", "do not copy to" or "do not copy
this file to", followed by "GitHub". Case, line breaks and Markdown signs between the words do not matter.

`check` reads every commit the remote does not have yet, not only the last one. It refuses when a commit
adds a marked file, even if a later commit renames or removes it. It also refuses an older version of a
marked file from before the marker was added, when any branch or tag in this clone has the marker: that
version usually says the same things. Names the file had before a rename count too. Taking the marker off in a
later commit clears that version, unless it only puts an old one back.

A copy under any other name is refused too: when it is the same file as such an older version, or when it
shares three or more long lines with a marked one and those are half of either file. Lines the remote already
has, or that a cleared version has, do not count. A copy that was rewritten is not found.

`install` writes a pre-push hook into this clone, for all its worktrees, that runs the same check on every
push. Nothing installs it for you, and it never replaces a hook that is already there. A push to a
--private-host is not checked.

The answer names files and commits, never what a file says.
Exit codes: 0 nothing marked, 1 refused, 2 could not tell, which is also a refusal.
"""
import os
import re
import shutil
import subprocess
import sys

# Split, so that this file does not carry the marker itself.
PHRASES = tuple(p + " git" + "hub" for p in ("not for", "not for public", "do not copy to", "do not copy this file to"))
MARKER = re.compile("|".join(r"[^a-z0-9]+".join(p.split(" ")) for p in PHRASES).encode(), re.I)
LFS_POINTER = b"version https://git-lfs"
HOOK_LINE = "# private-file-guard hook"
# What is read must be what is sent: no replace refs, no grafts, no fetching of missing objects.
ENV = {
    **os.environ,
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_GRAFT_FILE": os.devnull,
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_TERMINAL_PROMPT": "0",
}


class CannotTell(Exception):
    pass


def git(*args, stdin=b"") -> bytes:
    r = subprocess.run(["git", *args], input=stdin, capture_output=True, env=ENV)
    if r.returncode != 0:
        # git's own message can hold a URL with a password in it, so only the command is named.
        raise CannotTell(f"git {args[0]} failed")
    return r.stdout


def marked(data: bytes) -> bool:
    return bool(MARKER.search(data.replace(b"\0", b"")))


def commit_of(rev: str) -> str:
    try:
        return git("rev-parse", "--verify", "--quiet", "--end-of-options", rev + "^{commit}").decode().strip()
    except CannotTell:
        raise CannotTell(f"{ascii(rev)} is not a commit in this clone, or a tag on one") from None


def commits_on(remote: str):
    """The commits the remote says it has now, as far as this clone knows them."""
    try:
        listing = git("ls-remote", "--", remote)
    except CannotTell:
        raise CannotTell("the remote did not say what it already has") from None
    shas = {line.split()[0].decode() for line in listing.splitlines()}
    query = "".join(f"{s}^{{commit}}\n" for s in sorted(shas)).encode()
    rows = [r.split() for r in git("cat-file", "--batch-check", stdin=query).decode().splitlines()]
    return [r[0] for r in rows if len(r) == 3 and r[1] == "commit"]


def versions(revs, without):
    """(commit, path, blob) for each file version the commits bring in, oldest first; merges against every parent."""
    spec = "".join(f"{r}\n" for r in revs) + "".join(f"^{r}\n" for r in without)
    commits = git("rev-list", "--topo-order", "--reverse", "--stdin", stdin=spec.encode())
    raw = git("diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "--no-renames", "--no-abbrev", "-z", stdin=commits)
    found, commit, parts = [], "", iter(raw.split(b"\0"))
    for part in parts:
        if part.startswith(b":"):
            _, mode, _, blob, status = part.decode().split(" ")
            path = next(parts)
            if status != "D" and mode != "160000":  # gone, or a pointer to another repository
                found.append((commit, path, blob))
        elif part:
            commit = part.decode().split()[0]
    return found


def read_blobs(blobs):
    with subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=ENV) as p:
        for blob in sorted(blobs):
            p.stdin.write(f"{blob}\n".encode())
            p.stdin.flush()
            head = p.stdout.readline().split()
            if len(head) != 3 or head[1] != b"blob":
                raise CannotTell(f"file version {blob} is not in this clone")
            data = p.stdout.read(int(head[2]))
            p.stdout.read(1)
            if len(data) != int(head[2]):
                raise CannotTell(f"file version {blob} could not be read")
            yield blob, data


def marked_blobs(blobs, refuse_pointers: bool):
    hits = set()
    for blob, data in read_blobs(blobs):
        if refuse_pointers and data.startswith(LFS_POINTER):
            raise CannotTell(f"file version {blob} is in large file storage, so its text is not here to read")
        if marked(data):
            hits.add(blob)
    return hits


def long_lines(data: bytes):
    """The lines that say something of their own: a short one is in many files."""
    return {line for line in (b" ".join(raw.split()) for raw in data.replace(b"\0", b"").splitlines()) if len(line) >= 40}


def copies(blobs, private, cleared):
    """The blobs that hold much of a private text, less what the cleared blobs say as well."""
    free = set().union(*(long_lines(d) for _, d in read_blobs(cleared)))
    texts = [t for t in (long_lines(d) - free for _, d in read_blobs(private)) if t]
    if not texts:
        return set()
    found = set()
    for blob, data in read_blobs(blobs):
        lines = long_lines(data) - free
        if any(len(lines & t) >= max(3, min(len(lines), len(t)) / 2) for t in texts):
            found.add(blob)
    return found


def is_ancestor(older: str, newer: str) -> bool:
    return subprocess.run(["git", "merge-base", "--is-ancestor", older, newer], env=ENV, capture_output=True).returncode == 0


def check(remote: str, revs):
    """One line for each marked file version that sending `revs` to `remote` would publish."""
    if not revs:
        raise CannotTell("nothing was named to send")
    if git("rev-parse", "--is-shallow-repository").strip() != b"false":
        raise CannotTell("this is a shallow clone, so older commits cannot be read")
    tips = [commit_of(r) for r in revs]
    try:  # where a push goes, which need not be where a fetch comes from
        urls = git("remote", "get-url", "--push", "--all", "--", remote).decode().split("\n")[:-1]
    except CannotTell:
        urls = [remote]
    if len(urls) != 1:
        raise CannotTell("this remote pushes to more than one place, so check each by its URL")
    public = commits_on(urls[0])
    sent = versions(tips, public)
    hits = marked_blobs({b for _, _, b in sent}, refuse_pointers=True)

    # The same files anywhere else in this clone: a version from before the marker says what the marked one says.
    refs = git("for-each-ref", "--format=%(objectname)").decode().split()
    query = "".join(f"{s}^{{commit}}\n" for s in sorted(set(refs))).encode()
    rows = [r.split() for r in git("cat-file", "--batch-check", stdin=query).decode().splitlines()]
    everywhere = [r[0] for r in rows if len(r) == 3 and r[1] == "commit"]
    known = versions(everywhere + tips, public)
    known_hits = marked_blobs({b for _, _, b in known}, refuse_pointers=False)
    marks = {}
    for commit, path, blob in known:
        if blob in known_hits:
            marks.setdefault(path, set()).add(commit)
    for path in list(marks):  # and under the names it had before
        spec = ":(literal)" + os.fsdecode(path)
        names = git("log", "-z", "--follow", "--name-only", "--format=", *sorted(marks[path]), "--", spec)
        for name in names.split(b"\0"):
            if name.strip():
                marks.setdefault(name, set()).update(marks[path])

    public_files = versions(public, []) if hits or marks else []
    already = {(p, b) for _, p, b in public_files}

    def from_before(path, blob):
        """Not a version that came after the mark and took it off on purpose."""
        holders = {c for c, p, b in known if (p, b) == (path, blob)}
        older = any(m != c and is_ancestor(c, m) for c in holders for m in marks[path])
        return older or not any(m != c and is_ancestor(m, c) for c in holders for m in marks[path])

    others = {b for _, p, b in known if p in marks} - known_hits
    free = {b for _, _, b in public_files}
    unmarked = {b: any(from_before(p, b) for p in {p for _, p, x in known if x == b and p in marks}) for b in others - free}
    before = {b for b, old in unmarked.items() if old}
    cleared = {b for _, p, b in public_files if p in marks} | (set(unmarked) - before)
    elsewhere = {b for _, p, b in sent if p not in marks} - hits - free
    copied = (elsewhere & before) | copies(elsewhere - before, known_hits, cleared) if known_hits else set()

    lines, seen = [], set()
    for commit, path, blob in sent:
        if (path, blob) in seen or (path, blob) in already:
            continue
        seen.add((path, blob))
        name = ascii(path.decode("utf-8", "replace"))
        if blob in hits:
            lines.append(f"{name} is marked, in commit {commit}")
        elif path in marks:
            if from_before(path, blob):
                lines.append(f"{name} is marked elsewhere in this clone, and this version is from before that, in commit {commit}")
        elif blob in copied:
            lines.append(f"{name} is a copy of a file that is marked elsewhere in this clone, in commit {commit}")
    return lines


def check_files(paths):
    if not paths:
        raise CannotTell("no file was named")

    def unreadable(err):
        raise err

    lines = []
    for top in paths:
        walk = os.walk(top, onerror=unreadable) if os.path.isdir(top) else [("", [], [top])]
        for folder, _, names in walk:
            for name in sorted(names):
                path = os.path.join(folder, name)
                with open(path, "rb") as f:
                    if marked(f.read()):
                        lines.append(f"{ascii(path)} is marked")
    return lines


def host_of(url: str) -> str:
    m = re.fullmatch(r"(?:https?|ssh)://(?:[\w.-]+@)?([\w.-]+)(?::\d+)?/\S*", url)
    m = m or re.fullmatch(r"(?:[\w.-]+@)?([\w.-]+):(?!//)\S*", url)
    return m.group(1).lower() if m else ""


def hook(url: str, private_hosts):
    """git gives a pre-push hook one line for each branch or tag: local name, local id, remote name, remote id."""
    if host_of(url) in private_hosts:
        return []
    rows = [line.split() for line in sys.stdin.read().splitlines()]
    if not rows or any(len(r) != 4 or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", r[1]) for r in rows):
        raise CannotTell("git did not say what is being sent (a push with nothing new looks like this too)")
    sending = [r[1] for r in rows if set(r[1]) != {"0"}]  # all zeros is a deletion: nothing is sent
    return check(url, sending) if sending else []


def install(private_hosts) -> None:
    if any(not re.fullmatch(r"[\w.-]+", h) for h in private_hosts):
        raise CannotTell("a private host is a plain name, such as forge.example.org")
    if subprocess.run(["git", "config", "--get", "core.hooksPath"], capture_output=True).returncode == 0:
        raise CannotTell(
            "core.hooksPath is set, so the hooks are managed elsewhere. Nothing was installed. "
            "Call this script from there: private-file-guard.py hook <remote> <url>"
        )
    hooks = os.path.join(git("rev-parse", "--path-format=absolute", "--git-common-dir").decode().rstrip("\n"), "hooks")
    target = os.path.join(hooks, "pre-push")
    if os.path.lexists(target):
        with open(target, encoding="utf-8", errors="replace") as f:
            if HOOK_LINE not in f.read():
                raise CannotTell(f"{target} is already there and is not ours. Nothing was installed")
    os.makedirs(hooks, exist_ok=True)
    # A copy beside the hook, so that a checkout from before this script existed is checked too.
    shutil.copyfile(os.path.abspath(__file__), os.path.join(hooks, "private-file-guard.py"))
    flags = "".join(f" --private-host {h}" for h in private_hosts)
    with open(target, "w", encoding="utf-8") as f:
        f.write(
            f"#!/bin/sh\n{HOOK_LINE}. Delete this file to remove it.\n"
            f'exec python3 "$(dirname "$0")/private-file-guard.py" hook "$1" "$2"{flags}\n'
        )
    os.chmod(target, 0o755)
    print(f"private-file-guard: installed {target}")


def main(argv) -> int:
    command, rest = (argv[0], argv[1:]) if argv else ("", [])
    hosts, plain = [], []
    words = iter(rest)
    for word in words:
        if word == "--private-host":
            hosts.append(next(words, "").lower())
        else:
            plain.append(word)
    try:
        if command == "check" and plain:
            lines = check(plain[0], plain[1:])
        elif command == "files":
            lines = check_files(plain)
        elif command == "hook" and len(plain) == 2:
            lines = hook(plain[1], hosts)
        elif command == "install" and not plain:
            install(hosts)
            return 0
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except (CannotTell, OSError) as err:
        print(f"private-file-guard: REFUSED, could not tell: {err}", file=sys.stderr)
        return 2
    if not lines:
        print("private-file-guard: ok, nothing marked", file=sys.stderr)
        return 0
    print(f"private-file-guard: REFUSED, {len(lines)} marked file version(s):", file=sys.stderr)
    for line in lines[:50]:
        print(f"  {line}", file=sys.stderr)
    if len(lines) > 50:
        print(f"  and {len(lines) - 50} more", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
