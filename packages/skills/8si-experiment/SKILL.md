---
name: 8si-experiment
description: 8SI step 4 — one commit, one variable, one area, with a revert command proven to apply
trigger: /8si-experiment
tools: [read_file, write_file, edit_file, list_files, search_symbols, run_command]
---

# /8si-experiment

## Inputs

- `.8si/<slug>/hypothesis.md` — the claim, its `B`, its `Command`, and the
  `At commit` the claim was written against.
- `.8si/<slug>/baseline.md` — `Commit`.
- **SLUG** — the same slug.

**Refusal.** The hypothesis must exist and carry numeric `A` and `B` plus a
`Kill:` line. A hypothesis missing any of them is a wish, and the commit below
would be an unattributable change made in service of it.

```bash
D=".8si/$SLUG"; H="$D/hypothesis.md"; B="$D/baseline.md"
[ -s "$H" ] || { echo "8si-experiment: hypothesis.md missing — run /8si-hypothesis first"; exit 1; }
grep -qE '^A:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$H" || { echo "8si-experiment: hypothesis has no numeric A"; exit 1; }
grep -qE '^B:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$H" || { echo "8si-experiment: hypothesis has no numeric B"; exit 1; }
grep -qE '^Kill:.*[0-9]' "$H"                       || { echo "8si-experiment: hypothesis has no numbered kill condition"; exit 1; }
```

## What this step must produce

`.8si/<slug>/experiment.md` — the commit that tests the claim, described well
enough that a stranger can revert it, and a check proving the revert applies.

```
# Experiment — <slug>

Hypothesis:      .8si/<slug>/hypothesis.md
Variable:        <the one thing changed, one sentence>
Area:            <single directory prefix the change lives under>
Paths:           <comma-separated exact files that may change>
Commit:          <sha>
Parent:          <sha>
Files:           <n>
Lines:           <n>
Revert:          git revert --no-edit <sha>
Revert check:    <the reverse-apply check passed>
Single commit:   yes
```

## The failure this prevents

**A commit with several changes, in which nothing can be attributed.**

This repository contains one, and it is not unusual. `d128aef2` is titled
`tests: make main green (host and cross-file leaks)`:

```bash
git show --stat --format='%h %s' d128aef2 | tail -1
# 12 files changed, 77 insertions(+), 14 deletions(-)
git show --name-only --format='' d128aef2 | sed '/^$/d' | cut -d/ -f1-2 | sort -u
# apps/tui
# packages/eight
# packages/local-model-server
# packages/orchestration
# packages/permissions
# packages/providers
# packages/table
# packages/tools
# packages/voice
```

Twelve files across nine areas, one of them not a test at all
(`packages/table/bake.ts`). If a suite count moves after that commit, the move
could belong to the voice fix, the permissions fix, the provider test, or the
`bake.ts` edit. There is no command that separates them, because the commit did
not.

The same shape appears in `docs/8mad/phase2-auth/epics.md`, where slices bundle
schema, CLI and interface work into one ticket. The measurement problem is
identical at a larger grain: a slice that changes five things has a status, not a
result.

An experiment is the opposite of this. One commit, one variable, one area, and a
revert that is proven to apply before the measurement run — so that a negative
result costs one command rather than one afternoon.

## Do

### 1. Change one thing

`Variable:` is one sentence naming the mechanism, not the goal:

```
Variable:      replace the per-file regex scan in the token counter with a single pass over the buffer
```

"Make the harness faster" is not a variable; it is the hypothesis restated.

### 2. Stay in one area

`Area:` is a single prefix, e.g. `packages/memory/`. Every changed file must
start with it. This is the mechanical form of "one variable": a change that
crosses areas is a change whose effect cannot be isolated, even if each edit
looks small.

An implementation file and its test in the same area are one variable. A file in
`packages/memory/` and a file in `apps/tui/` are two.

### 3. Commit once, on top of the baseline

```bash
git rev-parse HEAD        # must equal baseline Commit
# ... edit the variable ...
git add benchmarks/parse.ts
git commit -m "8si demo: single pass over the buffer"
git rev-parse HEAD        # becomes Commit
```

The parent must be the baseline commit. Not a commit made after it, not a rebase
that moved it — the tree the baseline measured, plus exactly this change.

### 4. Prove the revert applies before measuring

```bash
git diff "$COMMIT^" "$COMMIT" | git apply -R --check -
```

Exit 0 means the reverse patch applies cleanly to the current tree. This is not
the same as "the commit could be reverted in principle": a file that changed
underneath, a mode change, or a rename makes `git revert` fail at the moment you
most need it.

`Revert:` records the command, not the intention:

```
Revert:          git revert --no-edit 1a2b3c4
```

### 5. Record the size

```bash
git show --stat --format='' "$COMMIT" | tail -1
```

`Files:` and `Lines:` are recorded, not judged. They are what step 6 and the log
compare against the measured effect, so a later reader can see whether a 4%
movement cost 4 lines or 400.

### 6. Do not fix anything on the way

A type error found while editing is fixed in the next experiment, or in a
separate commit that is explicitly not part of this one. The moment the commit
contains a drive-by fix, the measurement has two candidate causes and the loop
has to start again from a new baseline.

## Checks

```bash
C=$(sed -n 's/^Commit:[[:space:]]*//p' "$D/experiment.md" | tr -d '[:space:]')
P=$(sed -n 's/^Parent:[[:space:]]*//p' "$D/experiment.md" | tr -d '[:space:]')
AREA=$(sed -n 's/^Area:[[:space:]]*//p' "$D/experiment.md" | tr -d '[:space:]')
NF=$(sed -n 's/^Files:[[:space:]]*//p' "$D/experiment.md" | tr -d '[:space:]')
BASE=$(sed -n 's/^Commit:[[:space:]]*//p' "$B" | tr -d '[:space:]')
HCOMMIT=$(sed -n 's/^At commit:[[:space:]]*//p' "$H" | tr -d '[:space:]')

# one commit, one parent, no merge
[ "$(git rev-list --parents -n 1 "$C" | wc -w)" = "2" ] || { echo "8si-experiment: $C is a merge commit"; exit 1; }
[ "$(git rev-list --count "$P".."$C")" = "1" ]        || { echo "8si-experiment: more than one commit between parent and commit"; exit 1; }

# the parent is the tree the baseline measured and the claim was written against
[ "$P" = "$BASE" ]   || { echo "8si-experiment: parent is not the baseline commit"; exit 1; }
[ "$P" = "$HCOMMIT" ] || { echo "8si-experiment: parent is not the commit the hypothesis names"; exit 1; }

# every file is inside the declared area
for f in $(git diff --name-only "$P".."$C"); do
  case "$f" in
    "$AREA"*) ;;
    *) echo "8si-experiment: $f is outside Area $AREA — that is a second variable"; exit 1 ;;
  esac
done

# the recorded count is the real count
[ "$(git diff --name-only "$P".."$C" | wc -l | tr -d ' ')" = "$NF" ] || {
  echo "8si-experiment: Files does not match the commit"; exit 1; }

# the revert is proven, not asserted
git diff "$P".."$C" | git apply -R --check - || { echo "8si-experiment: reverse patch does not apply"; exit 1; }
```

## Fail conditions

- **More than one commit between `Parent` and `Commit`** — squash it, or measure
  the last commit only by making it a child of the first.
- **`Parent` is not the baseline commit** — the tree changed between baseline and
  experiment. Re-baseline; do not measure a delta across an unrecorded change.
- **A changed file is outside `Area`** — two variables. Split the commit.
- **The reverse patch does not apply** — there is no revert. Fix that before
  measuring, or a failed experiment leaves the tree in a state no command can
  undo.
- **`Variable` names a goal rather than a mechanism** — step 6 will have to
  decide whether "faster" happened, and no number can settle a goal.
- **A formatting or lint change rode along** — that is a drive-by. It belongs in
  its own commit, and its presence here makes every future diff of this area
  larger than the change that mattered.
