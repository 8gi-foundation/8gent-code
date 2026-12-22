---
name: 8mad
description: Run the 8mad planning workflow — scope, brief, PRD, architecture, epics, edge cases, then gate the plan before any code exists
trigger: /8mad
tools: [read_file, write_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <slug> [problem statement]
---

# /8mad — planning and decomposition orchestrator

## Inputs

- **SLUG**: `ARGUMENT 1` — lowercase kebab-case, becomes the directory name under
  `docs/8mad/`. Refuse anything else, because every downstream path is derived
  from it and a slug with a space silently writes a second plan.
- **PROBLEM**: the rest of `ARGUMENTS` — what the user wants planned, in their
  words.
- **Repository at HEAD** — the state the plan describes.

```bash
case "$SLUG" in ""|*[!a-z0-9-]*) echo "8mad: slug must be lowercase kebab-case"; exit 1;; esac
[ -n "$PROBLEM" ] || { echo "8mad: no problem statement given"; exit 1; }
```

## Why this exists, and how it differs from `/8dw`

`/8dw` asks **is this change proven?** — one claim, a baseline, a falsification, a
measured delta. `/8stack` asks **which layers did this change touch?** — breadth
across boundaries for a change that already exists.

`/8mad` asks the question that must be answered first: **is this thing worth
building, and is it cut into pieces that can each be proven?** It produces no
code. Its output is a set of documents that `/8dw` and `/8stack` later run
against, one slice at a time.

The failure it prevents is a **plan written directly into a prompt**. Not a bad
plan — a plan with no artefact. It lives in the message that spawned the work,
which costs three concrete properties:

- **It cannot be reviewed.** Review means reading a file with a diff. A plan
  inside a prompt has no diff, so "the plan said" is a recollection, not a
  citation.
- **It cannot be diffed.** Between Monday and Thursday, requirement 4 quietly
  loses its acceptance criterion and gains a "nice to have". Nobody can point at
  the line that changed.
- **It cannot be re-run when the model changes.** A prompt is a specification
  executed by a model. Swap the model, replay the prompt, and you get a different
  decomposition — with no record of the first one to compare against. The plan is
  not reproducible, so "we tried that" and "we did not try that" are
  indistinguishable.

The artefact format is not invented here. `docs/8mad/` already holds plans in
exactly this shape — `phase2-auth/` carries a `project-brief.md`, `prd.md`,
`architecture.md`, `epics.md`, and `loop-stop-conditions/` carries an
`edge-case-catalog.md`. Read one before writing one; the target is that form.

## What this step must produce

Seven files under `docs/8mad/<slug>/`, written in order, each by the step that
owns it, plus one verdict:

```
docs/8mad/<slug>/scope.md              <- /8mad-scope      (step 1)
docs/8mad/<slug>/project-brief.md      <- /8mad-brief      (step 2)
docs/8mad/<slug>/prd.md                <- /8mad-prd        (step 3)
docs/8mad/<slug>/architecture.md       <- /8mad-architecture (step 4)
docs/8mad/<slug>/epics.md              <- /8mad-epics      (step 5)
docs/8mad/<slug>/edge-case-catalog.md  <- /8mad-edgecases  (step 6)
docs/8mad/<slug>/confirm.md            <- /8mad-confirm    (step 7, the gate)
```

A run that reaches step 7 and returns `FAIL` is a **completed run** — the gate
found the gap while the plan was still cheap to change. A run that skips a step,
or that stops early and calls the remainder "obvious", is not.

## The chain

Each step reads its immediate predecessor, plus the earlier artefacts it traces
against. The column on the right is the reason the order is fixed: it is what the
step cannot do without.

| # | Command | Produces | Reads — and refuses without it |
|---|---------|----------|-------------------------------|
| 1 | `/8mad-scope` | `scope.md` | the repository at HEAD (no predecessor) |
| 2 | `/8mad-brief` | `project-brief.md` | `scope.md` |
| 3 | `/8mad-prd` | `prd.md` | `project-brief.md`, and the `C` IDs in it |
| 4 | `/8mad-architecture` | `architecture.md` | `prd.md`, and the `R` IDs in it |
| 5 | `/8mad-epics` | `epics.md` | `architecture.md` (its `D` entries) and `prd.md` (its `R` IDs) |
| 6 | `/8mad-edgecases` | `edge-case-catalog.md` | `epics.md` (its `S` slices) and `prd.md` |
| 7 | `/8mad-confirm` | `confirm.md` | all six |

The chain is `scope -> brief -> prd -> architecture -> epics -> edgecases ->
confirm`. It is a chain and not a menu because each artefact is checked by
reference to the one before it: a requirement cites a criterion, a slice cites a
requirement, an edge case cites a slice. Written out of order, the references
point at numbers that do not exist yet, and the gate has nothing to trace.

## Step 1 — Preflight

```bash
mkdir -p "docs/8mad/$SLUG"
git log --oneline -10 -- "docs/8mad/$SLUG" | cat
```

If that log returns commits, the directory has content: this is a **revision**,
not a new plan. Say so, and use the revision rule below.

## Step 2 — Execute, sequentially

Invoke each step as a Task, carrying the slug, the problem statement, and the
path of the artefact the step must consume. Do not let a step invent its input;
pass the path and make it read the file.

After each step, verify the artefact exists, is non-empty, and contains the
identifiers the next step needs:

```bash
need() { [ -s "docs/8mad/$SLUG/$1" ] || { echo "8mad: $1 missing or empty"; exit 1; }; }
need scope.md; need project-brief.md; need prd.md
need architecture.md; need epics.md; need edge-case-catalog.md
```

`-s` proves size, not sufficiency. A file containing only a title passes it. Each
step therefore states its own sufficiency check — `grep -cE '^\| C[0-9]'` for the
brief, `grep -cE '^\| R[0-9]'` for the PRD, and so on — and refuses on an empty
result.

## Step 3 — Refusal rule

Every step opens by testing its predecessor, and refuses rather than starting with
a guess:

```bash
[ -s "docs/8mad/$SLUG/project-brief.md" ] || {
  echo "8mad: project-brief.md missing or empty — run /8mad-brief first"; exit 1; }
```

A step that proceeds without its input does not produce a weaker artefact; it
produces a plausible one, which is worse, because the gate will later report it
as present.

## Step 4 — Revision, forward only

When a revision changes an artefact at step `n`, re-run steps `n..7`. Never patch
a downstream document to match a changed upstream one. Forward-only is the rule
because the alternative — editing `epics.md` so it agrees with a rewritten
`prd.md` — produces two documents that agree with each other and neither of which
was verified against its own input.

## Step 5 — Parallelism

**None.** Unlike `/8dw`, no step here is a measurement that benefits from
isolation. A brief written concurrently with a PRD will disagree about the number
in criterion `C2`, and the disagreement is invisible because both files are
complete. One writer per artefact; the chain runs serially.

Reading may be delegated (a subagent may survey the tree), writing may not.

## Step 6 — Progress

```
[8mad] Step N/7: <step> — <DONE|REFUSED|FAIL>
```

## Step 7 — Final report

```
8mad Complete
  Slug:      <slug>
  Chain:     <n>/7
  Verdict:   <PASS|FAIL from /8mad-confirm>
  Criteria:  <n brief criteria -> m requirements>
  Slices:    <n, each naming a verifying command>
  Edges:     <n catalogued, n with a detection>
  Decisions: <n logged, n with alternatives and a reversal condition>
  Unproven:  <what the gate could not check, and why>
```

`Unproven` is mandatory and may not be empty. If everything was checked, write
"none" — after checking, not before.

## Rules

1. **One artefact, one writer, one pass.** A later step may fail and send the run
   back; it may not rewrite an earlier artefact to fit itself.
2. **A step that cannot fill a required field stops.** It does not write a stub.
   An empty section is worse than a missing file, because `-s` passes and the gate
   reads a heading as content.
3. **`8mad` produces no code.** Its last act is a gate. Implementation belongs to
   `/8dw` (one claim, one target) and `/8stack` (one change, many layers), each
   slice separately.
4. **Never invent a symbol, a number or a command to complete a table.** Run the
   command, or record the row as unknown and fail the gate. A fabricated
   `Measured by` cell is the one defect this workflow cannot detect later,
   because the next agent will trust it.
