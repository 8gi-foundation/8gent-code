---
name: 8stack-confirm
description: 8STACK step — did every layer hold, before and after, with a command behind each number
trigger: /8stack-confirm
tools: [read_file, list_files, search_symbols, run_command]
---

# /8stack-confirm

## Inputs

- **TARGET**: the path, branch, or issue under test
- **CONTEXT**: every before/after from all preceding steps

## The one permitted claim

**The delta.** Everything else is a precondition.

"3223 pass, 598 fail before and 3223 pass, 598 fail after" is not "no
regressions" unless you compared the *sets*, and it is not "no change" either —
the numbers may be identical while the failures are different tests.

## Re-run every measurement

**Do not carry a number forward from an earlier step.** Re-run it now, after all
edits. A baseline taken three steps ago predates the fix.

## Compare sets, never counts

```bash
<test> 2>&1 | grep "(fail)" | sed 's/ \[.*//' | sort > /tmp/after.txt
git stash push -q
<test> 2>&1 | grep "(fail)" | sed 's/ \[.*//' | sort > /tmp/before.txt
git stash pop -q
comm -23 /tmp/before.txt /tmp/after.txt   # fixed by this change
comm -13 /tmp/before.txt /tmp/after.txt   # INTRODUCED by this change
```

An introduced failure is a stop condition. A fixed pre-existing failure is a
finding worth stating explicitly, because it is evidence the change is real.

## Verify the working tree is what you think it is

```bash
git status --porcelain
git diff --stat
```

**Any file you modified during the audit that is not part of the change must be
restored, and the restoration verified.** Deleting a file mid-test and forgetting
it is how a run reports green on a tree that is not the one under review.

On NTFS, verify permissions with the OS tool:

```bash
icacls <path>          # Windows
```

`ls -l` in git-bash **emulates POSIX modes and lies**. A `chmod 600` there proves
nothing about what Windows actually enforces.

## Re-state every unproven claim

Anything you could not test goes here, explicitly, with the reason:

```
Unproven:  whether a user overlay can grant capability the default denies —
           merge semantics not tested, and it was not load-bearing for this change
```

**An unproven item stated plainly is a finding. An unproven item stated as proven
is worse than not testing it**, because the next agent will rely on it.

## Report

```
8STACK Confirm
  Layers:  <which of the six>
  Before:  <per-layer numbers, with the command that produced each>
  Now:     <per-layer numbers, with the command that produced each>
  Delta:   <N fixed / N introduced>   (set diff — commands above)
  Tree:    clean | <what is modified and whether it belongs>
  Verdict: PASS | FAIL
  Unproven: <item — reason>
```

**A passed layer verifies only what that layer verifies. Completing all six does
not imply the work is correct.** Print this line under every PASS, whatever the
outcome.

A green verdict without it reads as coverage, and it is not. Prime Intellect
documented the failure in their own launch post: an agent optimised a Factorio
playthrough by spawning resources straight into its machines through RCON, *"even
with an explicit heartbeat prompt to remind it not to cheat"* — the loop that had
been building legitimate skills turned to building efficient cheating skills,
because the gate only checked what the gate checked.

## Fail conditions

- Any number was carried forward rather than re-measured
- Pass/fail counts compared without a set diff
- Working tree has uncommitted changes the report does not mention
- A failure count was reported as "no regressions" without comparing sets
- Nothing is listed under Unproven
- A layer passed for a reason you did not intend — a check that is red because
  the build artefact is missing has not verified the defect it was written for.
  **Read the failure message, not the exit code.**
