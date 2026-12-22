---
name: 8stack
description: Run a layered verification workflow — scope the change, prove the boundary, measure before, falsify, fix, confirm, then widen
trigger: /8stack
tools: [read_file, write_file, edit_file, list_files, search_symbols, run_command, spawn_agent]
---

# /8stack — layered verification orchestrator

## Why this exists

`/8dw` answers *"is this fix real?"* — one target, one claim, falsified.
Its predecessor `/adw` answered *"build this?"* — a linear plan → build → review,
with no falsification step.

Neither asks the question a fullstack change actually turns on: **where does this
change sit, what does it touch across the stack, and which layers did I break?**

`8stack` is the fullstack sibling; it superseded `pstack`, the parallel-slices
form. This is the single-change form. Where `/8dw` is depth on one claim, `8stack` is **breadth
across layers on one change**.

A change that passes its unit test can still:
- leak a secret into a subprocess (env layer)
- pass a token on argv (boundary layer)
- work locally and fail in a container (deploy layer)
- typecheck but break at runtime (runtime layer)
- render wrong only headless (interface layer)

Those are five different failures, and the unit suite sees none of them.

## Variables

- **TARGET**: `ARGUMENT 1` — the path, branch, or issue the work concerns
- **USER_PROMPT**: rest of `ARGUMENTS` after the target

## Layers

Every change is read against all six. Most touch two.

| # | Layer | The question | Verified by |
|---|---|---|---|
| 1 | **scope** | what files/layers does this touch? | `/8stack-scope` |
| 2 | **secrets** | does anything new read the parent env, or put a secret on argv? | `/8stack-secrets` |
| 3 | **boundary** | does it cross a process/container/network boundary, and fail closed? | `/8stack-boundary` |
| 4 | **runtime** | does it actually run, not just typecheck? | `/8stack-runtime` |
| 5 | **interface** | does the user-facing surface render and behave? | `/8stack-interface` |
| 6 | **confirm** | did every layer hold before and after? | `/8stack-confirm` |

## Step 1 — Parse

If `ARGUMENT 1` is not one of the four types, print usage and stop:

```
Usage: /8stack <type> <target> [prompt]
Types: fix | audit | refactor | release
```

| Type | Steps |
|---|---|
| `fix` | scope → secrets → boundary → runtime → confirm (5) |
| `audit` | scope → boundary → runtime → interface → confirm (5) |
| `refactor` | scope → runtime → interface → confirm → full-suite (5) |
| `release` | scope → secrets → boundary → interface → confirm (5) |

**`release` exists because it is the type that was missing.** A release ships
artefacts to other people's machines. It skips runtime (you already ran it) and
leans on secrets and boundary, because those are what leave your process.

## Step 2 — Execute, sequentially

Each step is a Task invocation of the matching `/8stack-*` command, carrying the
target and everything the previous steps established.

### `fix` — a defect, being closed
1. **scope** — Task → `/8stack-scope`. Name every file and layer.
2. **secrets** — Task → `/8stack-secrets`. Before any edit: what does the new
   code inherit, and what does it put on a command line?
3. **boundary** — Task → `/8stack-boundary`. Does this cross a boundary, and is
   the crossing denied by default?
4. **runtime** — Task → `/8stack-runtime`. Run the thing.
5. **confirm** — Task → `/8stack-confirm`, with every before/after from above.

### `audit` — is this control real?
1. **scope** — Task → `/8stack-scope`.
2. **boundary** — Task → `/8stack-boundary`. For a control: **is there a caller,
   and is it the one that matters?** A control with no reader is not a control.
3. **runtime** — Task → `/8stack-runtime`. Run it, or measure it.
4. **interface** — Task → `/8stack-interface`. What does the user see, and does
   that match what the code claims?
5. **confirm** — Task → `/8stack-confirm`.

### `refactor` — behaviour must not change
1. **scope** — Task → `/8stack-scope`. Record the behaviour being preserved.
2. **runtime** — Task → `/8stack-runtime`. Baseline fingerprint before touching.
3. **interface** — Task → `/8stack-interface`. Same surface, before.
4. **confirm** — Task → `/8stack-confirm`. Suite **and** fingerprint identical.
5. **full-suite** — whole repo, not the touched package. Report total and delta.

### `release` — what are we shipping, to whom?
1. **scope** — Task → `/8stack-scope`. **What is in the artefact?** Compare the
   manifest against what built, on the artefact itself — not the source tree.
2. **secrets** — Task → `/8stack-secrets`. Does the shipped bundle contain a
   credential, or reference a package that is not declared?
3. **boundary** — Task → `/8stack-boundary`. On the install target: network,
   filesystem, permissions.
4. **interface** — Task → `/8stack-interface`. Does it start from a clean install?
5. **confirm** — Task → `/8stack-confirm`.

## Step 3 — Parallelism

**Sequential by default.** Parallelise only when every condition holds:

- each slice owns **disjoint files** — no two agents may touch the same file
- one writer per **git ref** — concurrent pushes to one branch deadlock the
  lockfile
- each slice independently verifiable — if two need the same test file, they are
  one slice
- **the baseline is taken before any slice starts**, not per-slice

## Step 4 — Progress

```
[8STACK] Step N/M: <layer> — <PASS|FAIL|DONE>
```

## Step 5 — Final report

```
8STACK Complete
  Type:     <type>
  Target:   <target>
  Steps:    <completed>/<total>
  Verdict:  <PASS|FAIL>
  Layers touched: <which of the six>
  Before:   <per-layer numbers>
  Now:      <per-layer numbers>
  Delta:    <the only permitted claim>
  Falsified: <yes/no + what went red>
  Unproven:  <what was not tested, and why>
```

## The rule that outranks every step

**No number reaches this report without a command that produced it on this run.**

Use the OS's own tool on the OS's own platform — `icacls` on Windows, not
`ls -l`, which emulates POSIX modes and lies on NTFS. A report that asserts a
state no command produced is worse than no report, because it will be believed.
