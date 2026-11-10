---
name: 8mad-prd
description: 8mad step 3 — requirements with stable IDs, each traceable to exactly one brief criterion
trigger: /8mad-prd
tools: [read_file, write_file, search_symbols, run_command]
---

# /8mad-prd

## Inputs

- `docs/8mad/<slug>/project-brief.md` — the `C` criteria the requirements trace to.
- `docs/8mad/<slug>/scope.md` — the `S` items and `X` exclusions, copied forward
  verbatim.

**Refusal.** Both files must exist, be non-empty, and contain their identifier
rows. A brief whose only content is a title satisfies `-s`, so size alone is not
the test:

```bash
b="docs/8mad/$SLUG/project-brief.md"
[ -s "$b" ] || { echo "8mad-prd: project-brief.md missing or empty — run /8mad-brief first"; exit 1; }
test "$(grep -cE '^\| C[0-9]+' "$b")" -gt 0 || { echo "8mad-prd: brief has no C-IDs"; exit 1; }
[ -s "docs/8mad/$SLUG/scope.md" ] || { echo "8mad-prd: scope.md missing"; exit 1; }
```

## What this step must produce

`docs/8mad/<slug>/prd.md`, with:

1. **Requirements `R1`…`Rn`** — a table of ID, statement, source criterion,
   priority, and the check that will verify it.
2. **Stories attached to requirement IDs** — prose may hang off `R3`, but `R3` is
   what epics and the gate cite.
3. **Non-functional requirements with `R` IDs** — numbers and measurement, not a
   side table nobody gates.
4. **Out of scope copied verbatim** from `scope.md` with its `X` IDs.
5. **The trace table** — every `C` to its `R`s, every `R` to its `C`.

## The failure this prevents

**A requirement that cannot be traced, so it cannot be verified or cut.**

The recorded phase-2 plan carries two numbering systems that never meet. The PRD
numbers ten stories `US-001`…`US-010`. The epics file contains **zero**
occurrences of the string `US-0`:

```bash
grep -c "US-0" docs/8mad/phase2-auth/epics.md        # 0
grep -cE '\bR[0-9]+\b' docs/8mad/phase2-auth/prd.md  # 0
```

Nothing in the epics traces back to a requirement; nothing in the PRD traces
forward to a slice. Two consequences, both observed:

- **Nothing can be cut deliberately.** When the schedule slipped, the only
  available question was "which stories are P0?", answered by the order they
  appear in. `US-003` — tokens survive a terminal restart, without which every
  authenticated feature is a re-login — was indistinguishable from `US-009`, a
  weekly email digest.
- **Nothing can be called done.** The definition of done is a checkbox list with
  no reference to a requirement, so "all of it" is the only completion state
  available.

A traceable ID fixes both, because it makes the coverage set finite and printable.

## Do

### 1. Assign IDs, append only

`R1`, `R2`, … in creation order. IDs are **never reused and never renumbered**. A
withdrawn requirement keeps its ID and is marked `withdrawn`, because epics and
the gate cite the number and a renumber silently rewrites history.

### 2. One source criterion per requirement

Many requirements may serve one criterion. One requirement may not serve two: if
it does, it is two requirements sharing a sentence, and they will be verified at
different times. Split it.

A requirement serving no criterion is either scope creep or evidence that the
brief is missing a criterion. Resolve it in the brief and re-run from step 2 —
never by inventing a `C` in this file.

### 3. Write requirements that can be false

"Support GitHub OAuth" cannot fail, so it cannot pass. "A GitHub account with a
verified email produces a user record whose `email` equals the OAuth claim" can.

Every requirement is a testable statement: given this input, this observable
follows. If the statement contains "robust", "properly" or "seamless", it is a
quality adjective looking for a measurement.

### 4. Non-functional requirements get IDs too

Latency, storage, offline behaviour and data retention each become `R` rows with
a number and a measurement. Otherwise "offline mode must not crash" lives in a
table that no slice cites and no gate reads — which is exactly where the recorded
plan puts it.

### 5. Copy the exclusions verbatim

Paste the `X` rows from `scope.md`, with their IDs. A PRD that restates an
exclusion in its own words has quietly widened the plan; the diff between the two
files is the evidence.

### 6. Emit the trace table

Two directions, both printed:

```bash
# every criterion has at least one requirement
for c in $(grep -oE '^\| C[0-9]+' docs/8mad/$SLUG/project-brief.md | awk '{print $2}'); do
  grep -qE "\| $c \|" docs/8mad/$SLUG/prd.md || echo "untraced criterion: $c"
done

# every requirement cites exactly one criterion and a verification
awk -F'|' '/^\| R[0-9]+/ && ($4 ~ /^[[:space:]]*$/) { print "no source: " $2 }' docs/8mad/$SLUG/prd.md
awk -F'|' '/^\| R[0-9]+/ && ($4 ~ /,/)            { print "two sources: " $2 }' docs/8mad/$SLUG/prd.md
```

## Output

```markdown
# <Slug> — Product Requirements Document

**Author:** 8mad PRD
**Date:** <date>
**Version:** 1.0

## Requirements

| # | Requirement | Source | Priority | Verified by |
|---|---|---|---|---|
| R1 | <testable statement> | C1 | P0 | `<command or slice check>` |
| R2 | | C1 | P1 | |
| R3 | | C3 | P0 | |

## Stories

### US-1 — <title> (R1)
As a <segment>, I want <capability>, so that <outcome>.

Acceptance: <the observable that makes R1 true>

## Non-functional requirements

| # | Requirement | Target | Measured by |
|---|---|---|---|
| R8 | | `<n` | |

## Out of scope

| # | Excluded | Reason |
|---|---|---|
| X1 | | |

## Trace

| Criterion | Requirements |
|---|---|
| C1 | R1, R2 |
| C2 | R5 |

| Requirement | Criterion | Slice |
|---|---|---|
| R1 | C1 | (assigned in epics) |
```

The `Slice` column is filled in step 5. Leaving it blank here is correct; filling
it in here is inventing a slice that architecture has not yet permitted.

## Sufficiency check

```bash
f="docs/8mad/$SLUG/prd.md"
test "$(grep -cE '^\| R[0-9]+' "$f")" -gt 0 || echo "no requirements"
test "$(grep -cE '^\| C[0-9]+ \|' "$f")" -gt 0 || echo "no trace table"
```

## Fail conditions

- **A requirement cites two criteria** — split it.
- **A criterion is cited by no requirement** — the brief asked for something the
  plan does not build. Either add a requirement or withdraw the criterion in the
  brief.
- **A requirement has no `Verified by`** — it will be declared done by whoever
  wrote it.
- **An ID is renumbered between revisions** — the epics and the gate now cite a
  number that means something else.
- **An exclusion is paraphrased rather than copied** — the plan has grown by
  rewording.
