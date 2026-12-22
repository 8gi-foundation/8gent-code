---
name: 8dw
description: Run a verification-first workflow — baseline, fix, prove-it-can-fail, parallel where safe
trigger: /8dw
tools: [read_file, write_file, edit_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <target> [prompt]
---

# /8dw — verification-first workflow orchestrator

## Why this exists

Its predecessor `/adw` was a **linear** runner: plan → build → review → fix. Correct
for sequential feature work.

It has no notion of three things, and their absence produces a specific failure
mode — an agent reports a change as verified when the check could not have
detected the defect:

- **baseline** — a test count taken *before* the change, so a failure can be
  attributed
- **falsification** — a fix shown *able to fail*, or it proves nothing
- **scope** — what the check actually covered versus what was claimed

All three occurred in one session. `bun run typecheck` was cited repeatedly as
evidence for edits under `benchmarks/`, which `tsconfig.json` does not include —
the number was identical before and after because it read a different set of
files. Real `tsc` immediately found a bug. A fix was proposed on `chmod 600` over
NTFS, where `chmod` is a no-op. A "343-line diff" was asserted with no command
behind it; the files were byte-identical.

The unifying error: **treating the presence of a thing as evidence that it works.**

## Variables

- **TARGET**: `ARGUMENT 1` — the path, branch, or issue the work concerns
- **USER_PROMPT**: rest of `ARGUMENTS` after the target

## Step types

| Type | Steps |
|---|---|
| `fix` | baseline → falsify → fix → confirm (4) |
| `audit` | scope → read-path → evidence → verdict (4) |
| `refactor` | baseline → fix → confirm → full-suite (4) |

## Step 1 — Parse

If `ARGUMENT 1` is not one of the three types, print usage and stop:

```
Usage: /8dw <type> <target> [prompt]
Types: fix | audit | refactor
```

## Step 2 — Execute, sequentially

### `fix` — a defect, being closed

1. **baseline** — Task → `/8dw-baseline`. Run the relevant test/suite on the
   **unmodified** tree. Record the exact command and the pass/fail counts. If the
   suite is red before you start, you may not attribute any later failure to
   yourself — and you may not claim a fix greenened it without showing the delta.
2. **falsify** — Task → `/8dw-falsify`. Before fixing: confirm the check
   **can fail** on the real defect. Temporarily reintroduce the defect, show the
   check going red, restore. *If it does not go red, the check does not cover the
   defect — stop and say so, and write a check that does.*
3. **fix** — Task → `/8dw-fix`, with the baseline numbers and the falsification
   result. Minimal change; no drive-by edits.
4. **confirm** — Task → `/8dw-confirm`, with baseline + fix. Same command as
   baseline. The delta is the only claim permitted. If failures went up or a
   different set appeared, that is a regression regardless of intent.

### `audit` — is a control real?

1. **scope** — Task → `/8dw-scope`. What is under test, and **does the check
   cover it?** A check reading a different file set than the change is not
   evidence. State the coverage boundary before running anything.
2. **read-path** — Task → `/8dw-readpath`. For a control: is there a **caller**,
   and does the code **traverse the point it sits at**? A rule that evaluates
   correctly in isolation and is never invoked is not a control. Grep the callers.
3. **evidence** — Task → `/8dw-evidence`. Run it, or measure it. Where a claim
   cannot be tested on this machine, **say so** rather than assert.
4. **verdict** — Task → `/8dw-verdict`. Findings with commands, evidence, and
   what remains unproven.

### `refactor` — behaviour must not change

1. **baseline** — Task → `/8dw-baseline`. Full suite, plus a behavioural
   fingerprint: the specific outputs a caller depends on.
2. **fix** — Task → `/8dw-fix`, with the fingerprint.
3. **confirm** — Task → `/8dw-confirm`. Suite **and** fingerprint identical. Any
   behavioural drift is a failure even if tests pass.
4. **full-suite** — Task → `/8dw-fullsuite`. Whole repo, not the touched package.
   Report the total and the delta from baseline.

## Step 3 — Parallelism

**Sequential by default.** Parallelise only when every condition holds:

- each slice owns **disjoint files** — no two agents may touch the same file
- one writer per **git ref** — concurrent pushes to one branch deadlock the
  lockfile. This happened; three pushes to one branch hung for nine minutes
- each slice must be independently verifiable — if two need the same test file,
  they are one slice
- **the baseline is taken before any slice starts**, not per-slice

When unsure, run it sequentially. A correct serial run beats a parallel run that
half-finished.

## Step 4 — Progress

After each step:

```
[8DW] Step N/M: <step_name> — <PASS|FAIL|DONE>
```

## Step 5 — Final report

```
8DW Workflow Complete
  Type:     <type>
  Target:   <target>
  Steps:    <completed>/<total>
  Verdict:  <PASS|FAIL>
  Baseline: <command> -> <N pass / M fail>
  Now:      <command> -> <N pass / M fail>
  Delta:    <the only permitted claim>
  Falsified: <yes/no + what went red>
  Unproven:  <what was not tested, and why>
```

`Unproven` is mandatory and may not be empty. If everything was proven, write
"none" — but only after checking.

`Principled` is mandatory and may not be empty. Every principle named in the
run gets a line: **which decision it changed, and what the decision was.** A
principle citation with no decision behind it is the tell that you name-dropped
rather than applied — so a name with no decision is worse than no name at all.

```
Principled: <principle> -> <the decision it changed>
            <principle> -> named, no decision followed -> dropped from the report
```

## Rules

1. **Never report a number that no command produced this run.** If a figure is
   recalled rather than measured, either measure it or omit it.
2. **A fix is not verified until the check has been shown to fail on the
   defect.** A green test that never went red proves the test runs, not that it
   covers.
3. **Never edit a frozen or ratified record to make a check pass.** Re-freezing a
   manifest is a decision for a human; bring evidence, not a green tick.
4. **Report the tool's own limits.** If a check cannot see a file, say so rather
   than citing its output.
5. **Attribute honestly.** If the suite was red before, it stays red after, and
   that is not your regression — but also not your fix.
6. **Correct your own earlier claims in the report**, with the command that
   corrected them.
7. **Never cite a principle without the decision it changed.** If you catch
   yourself writing the name and not the consequence, the principle was not
   applied - it was decorative. Drop it from the report rather than leaving a
   name-drop that reads like rigour.
