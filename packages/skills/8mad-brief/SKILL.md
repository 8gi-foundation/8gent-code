---
name: 8mad-brief
description: 8mad step 2 — project brief with numbered success criteria, each measured by a command that exists
trigger: /8mad-brief
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8mad-brief

## Inputs

- `docs/8mad/<slug>/scope.md` — the problem statement, the `S` items and the `X`
  exclusions.
- The repository, so that every measurement named in the brief can be run.

**Refusal.** This step exits before writing anything if its predecessor is missing
or empty. The `-s` test is not enough on its own — a file with a heading passes
it — so the sufficiency check runs too:

```bash
f="docs/8mad/$SLUG/scope.md"
[ -s "$f" ] || { echo "8mad-brief: scope.md missing or empty — run /8mad-scope first"; exit 1; }
test "$(grep -cE '^\| S[0-9]+' "$f")" -gt 0 || { echo "8mad-brief: scope.md has no in-scope rows"; exit 1; }
```

## What this step must produce

`docs/8mad/<slug>/project-brief.md`, in the shape the repository already uses:

1. **Why this matters** — the problem from `scope.md`, retold with the cost of
   leaving it unsolved.
2. **User segments** — who is served, what each needs, and what each will reject.
3. **Constraints** — copied verbatim from `scope.md` with line references.
4. **Success criteria** — `C1`…`Cn`, each with a target, a measurement and a
   moment.
5. **Non-goals** — each citing the `X` ID it comes from.
6. **Risks** — each with a detection, not just a description.

## The failure this prevents

**Success criteria that no command can evaluate.**

The recorded brief measures one quantity twice, with two numbers. In
`project-brief.md` the row is `Auth flow latency`, target `< 3s from code entry
to JWT received`. In `prd.md` the row is `Auth flow completion time`, target
`< 30s end-to-end`. Same flow, ten times apart, and neither names when the clock
starts — "code entry" and "end-to-end" are not timestamps. A reviewer asked
whether the phase met its latency target can answer either way from the same
approved set of documents, and both answers are defensible.

The other rows are weaker still. `30%+ of active users create an account` needs an
analytics event, a definition of "active", and a query over both. No artefact
names any of the three. The number is a wish with a percent sign, and it will be
satisfied in a slide.

The rule that follows: **a criterion without a runnable measurement is not a
criterion.** Put it under Aspirations, where the gate does not read it, and be
honest about the difference.

## Do

### 1. Carry the constraints without paraphrasing

Copy the privacy, security and offline lines from `scope.md` verbatim, with their
line numbers. Paraphrase is how "no prompts are stored server-side" becomes
"minimal prompt retention", which is a different requirement and a different
product.

### 2. Write `C1`…`Cn`

Every row answers four questions in a fixed order:

| Column | What goes in it |
|---|---|
| Criterion | the quantity or behaviour, named once |
| Target | one number, one comparison, no range |
| Measured by | a command that runs on this repo, or a query with its file path |
| When | the moment of measurement: per login, per release, at 90 days |

A range is two criteria or none. "Up to 3s" is not a target; `< 3s` is.

```bash
# a criterion that names its own measurement
grep -cE '^\| C[0-9]+ .*\| .*\| .*\|' docs/8mad/$SLUG/project-brief.md
```

### 3. Numbers that exist today

Where the measurement cannot run yet because the feature does not exist, name
the command that *will* produce it and the file that must emit the event, then
mark the row `pending instrumentation` and list it under Risks. That is a
different state from "measured", and the gate treats it as such.

### 4. Non-goals trace to exclusions

Each non-goal carries the `X` ID and a one-line reason. A non-goal that cites no
exclusion is scope creep that has not decided yet.

### 5. Segments include what they reject

The rejection line is what becomes a requirement later. Anonymous mode exists in
the recorded plan because a segment said it would leave otherwise — and that, not
the tier table, is the reason the requirement is P0.

### 6. Risks carry a detection

"Friction kills adoption" is a mood. "If the device-flow completion rate in
`8gent auth status --usage` drops below 60%, the flow is too slow" is a risk,
because it names what would tell you it had happened.

## Output

```markdown
# <Slug> — Project Brief

**Author:** 8mad Brief
**Date:** <date>
**Status:** Draft

## Why this matters

<problem, from scope.md §Problem statement, with the cost of inaction>

## User segments

| Segment | Needs | Will reject | Consequence |
|---|---|---|---|
| | | | |

## Constraints

| # | Constraint | Source | Enforced by |
|---|---|---|---|
| K1 | | scope.md:NN | |

## Success criteria

| # | Criterion | Target | Measured by | When |
|---|---|---|---|---|
| C1 | | `<n` | `<exact command or query path>` | |
| C2 | | | | |

## Non-goals

| # | Not doing | From | Why |
|---|---|---|---|
| N1 | | X1 | |

## Risks

| # | Risk | Detection | Response |
|---|---|---|---|
| | | | |

## Aspirations

<criteria with no measurement. Named, not counted, ignored by the gate.>
```

## Sufficiency check

```bash
f="docs/8mad/$SLUG/project-brief.md"
test "$(grep -cE '^\| C[0-9]+' "$f")" -ge 3 || echo "fewer than three criteria"
awk -F'|' '/^\| C[0-9]+/ && ($5 ~ /^[[:space:]]*$/ || $5 ~ /^[[:space:]]*<.*>[[:space:]]*$/) { print "unmeasured criterion:" $2 }' "$f"
```

## Fail conditions

- **A criterion has no `Measured by`** — it belongs in Aspirations, not the table.
- **Two criteria measure the same quantity with different numbers** — which is the
  recorded `3s` / `30s` conflict. Pick one, and cite the decision in
  `architecture.md` when the architecture step records it.
- **A criterion is a state, not a measurement** ("fully local-first") — restate it
  as something a command can return.
- **A non-goal cites no exclusion** — either add the `X` row in scope and re-run
  from step 1, or drop the non-goal.
- **A risk has no detection** — it cannot be responded to, only worried about.
