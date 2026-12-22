---
name: 8stack-runtime
description: 8STACK step — run the thing, and get the real output rather than the shape of the output
trigger: /8stack-runtime
tools: [read_file, list_files, search_symbols, run_command]
---

# /8stack-runtime

## Inputs

- **TARGET**: the path, branch, or issue under test
- **CONTEXT**: layers and files from `/8stack-scope`

## The rule

**Typecheck is not a run.** `tsc --noEmit` proves the types line up. It does not
prove the entry point resolves, the module loads, or the thing produces output.

Three separate facts, and the suite usually only tests the first:

| Fact | Proved by |
|---|---|
| it compiles | `tsc --noEmit` |
| it loads | actually importing it |
| it produces the right output | running it |

## Part 1 — a clean-room run

**Run from a fresh checkout, not the working copy.** A working directory with
uncommitted state answers a different question than "does this commit work".

```bash
git clone --depth 1 --branch <branch> <remote> /tmp/clean-<name>
cd /tmp/clean-<name> && <install> && <run>
```

**Do not delete the clone directory while a transfer is in flight.** An empty
worktree mid-clone looks exactly like a broken install, and it will be reported
as one. If a run appears stuck, check that bytes are still arriving before you
call it dead — `objects/` mtime does not move during a pack fetch.

## Part 2 — the headless boundary

A TUI needs a TTY. A headless run will fail at raw mode, and **that failure is
usually not the platform**:

```
Raw mode is not supported on the current process.stdin
```

Reaching that error means the module loaded, React mounted, and the framework
initialised. **That is the success boundary for a headless run.** Say so, rather
than reporting it as a failure.

## Part 3 — read the whole error

Filters hide the cause. This is the difference between two real findings:

```
grep -i "error"          ->  some error
unfiltered               ->  Cannot find package 'react-devtools-core'
```

**Then install the artefact and reproduce.** Do not file from the source tree. A
build script in `main` tells you what `main` would do; it does not tell you what
the published package does. Those are different artefacts with different
manifests.

## Part 4 — compare sets, not counts

When checking for regressions, equal counts can hide different failures:

```bash
bun test 2>&1 | grep "(fail)" | sed 's/ \[.*//' | sort > /tmp/after.txt
git stash
bun test 2>&1 | grep "(fail)" | sed 's/ \[.*//' | sort > /tmp/before.txt
git stash pop
comm -23 /tmp/before.txt /tmp/after.txt   # fixed
comm -13 /tmp/before.txt /tmp/after.txt   # broken by this change
```

**Two equal-looking counts are not evidence of no change.** Neither is a diff
reported without a command behind it.

## Report

```
Runtime
  Clean room:  <path>  (fresh clone, exit code)
  Install:     <command> -> N packages, <time>, exit <code>
  Entry:       <command> -> <output>
  Headless:    reached <stage> — <what that proves>
  Unfiltered error: <the actual first line>
  Regressions: <N fixed / N introduced> (set diff, not counts)
```

## Fail conditions

- Only typechecked; never run
- Ran only in a dirty working directory
- Reported a filtered error string as the cause
- Claimed no regressions from equal pass/fail counts alone
