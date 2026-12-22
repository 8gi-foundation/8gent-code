---
name: 8mad-scope
description: 8mad step 1 — write the problem statement and the explicit out-of-scope list that bounds the plan
trigger: /8mad-scope
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8mad-scope

## Inputs

- **SLUG** — lowercase kebab-case, the directory name.
- **PROBLEM** — the user's statement of what to plan.
- **Repository at HEAD** — the tree the plan describes.

**Refusal, stated once and stated everywhere.** Every step in this family exits
before doing work when its predecessor artefact is missing or empty. This is the
one step with no predecessor, so the rule reaches it from the other side: this
file is what steps 2 to 7 refuse without, and it must also refuse to overwrite an
existing scope unless the run was declared a revision.

```bash
if [ -s "docs/8mad/$SLUG/scope.md" ] && [ "${REVISION:-0}" != "1" ]; then
  echo "8mad-scope: scope.md already exists — pass REVISION=1 to re-run"; exit 1
fi
```

## What this step must produce

`docs/8mad/<slug>/scope.md`, containing exactly these six things:

1. **The problem statement** — one paragraph, in terms of a behaviour someone can
   observe or a number someone can measure.
2. **In scope** — a numbered list (`S1`, `S2`, …), each item naming the observable
   it produces.
3. **Out of scope** — a numbered list (`X1`, `X2`, …), each item naming a reason
   and the artefact-level signal that would show it had crept back in.
4. **The boundary test** — one sentence that decides a borderline case without a
   meeting.
5. **The artefacts this plan will produce** — the chain, listed by path, so an
   omission is visible in a file rather than absent from a conversation.
6. **The amendment rule** — who may change scope, and what re-running looks like.

## The failure this prevents

**Scope discovered mid-build, so the PRD describes something else.**

The recorded phase-2 plan has this defect in its own approved files.
`prd.md` lists `LoRA marketplace (Phase 4+)` under Out of Scope, and
`architecture.md:104-109` ships `loraStatus` and `loraVersion` columns in the
phase-2 `preferences` table. The same PRD's P2 section carries `US-010 Personal
LoRA Ownership`. Each document is defensible alone; together they are a plan that
will be argued about during implementation, when changing it costs a rewrite of
the schema. Because the exclusion was a prose line rather than a row in a scope
document, no step could notice it had already been crossed.

The same PRD excludes `Email/password authentication (GitHub OAuth only for
now)`, and no requirement, story or configuration choice enforces it. Nothing
rejects a `password` field; there is simply no story asking for one yet. That is
the difference between a boundary and a preference — the first has a check, the
second has a sentence.

## Do

### 1. Read the tree before writing

What already exists changes what is worth planning. Do not scope from memory.

```bash
git log --oneline -20
git log --oneline -20 -- docs/8mad/
grep -rn "out of scope\|non-goal\|will not\|not planned" docs/ 2>/dev/null | head -40
```

The third command is how an earlier exclusion is found before it is contradicted.

### 2. Write the problem statement as a problem

"Auth is needed" names a solution. "A developer who codes on a laptop and a
desktop cannot carry model preferences between them, so the second machine behaves
differently for reasons they cannot inspect" is a problem: it names who is hurt,
what they cannot do, and why the current state is not merely unfinished.

One paragraph. No bullet list. If it needs a diagram it is two problems.

### 3. In scope, with observables

Each line must name what becomes true. A line that names only a technology
("add Convex") is a decision, not a scope item — decisions belong in step 4.

### 4. Out of scope, with signals

Each exclusion carries two things beyond its name:

- **Reason** — a constraint, a later phase, or a rejection of the approach.
- **Signal** — the grep, schema field or file that would exist if it crept in.
  `grep -rn "passwordHash" packages/` returning nothing is a signal. "We agreed
  not to" is not.

An exclusion with no signal is a wish. Strip it or make it checkable.

### 5. The boundary test

One sentence, of the form:

> A change is in scope if it makes `<observable>` true for `<user>` without
> `<constraint>`; anything requiring `<X>` is a separate plan.

This sentence is what the architecture step quotes when it declines to add a
component, and what the gate quotes when a slice satisfies no requirement.

### 6. Name the downstream artefacts

List the six files the rest of the chain writes. A plan that lists its own
artefacts makes a missing one visible; a plan that does not makes it invisible
until the gate.

### 7. Size check

More than about twelve in-scope items is two plans. Split on the boundary test,
not on a calendar: if two items would ship to different users or be verified by
different commands, they are separate plans with separate slugs.

## Output

Write `docs/8mad/<slug>/scope.md`:

```markdown
# <Slug> — Scope

**Author:** 8mad Scope
**Date:** <date>
**Status:** Draft

## Problem statement

<one paragraph>

## In scope

| # | Item | Observable it produces |
|---|------|------------------------|
| S1 | | |
| S2 | | |

## Out of scope

| # | Excluded | Reason | Signal if it creeps in |
|---|----------|--------|------------------------|
| X1 | | | `grep -rn "<term>" packages/` returns nothing |
| X2 | | | |

## Boundary test

A change is in scope if ... ; anything requiring ... is a separate plan.

## Artefacts this plan will produce

- `docs/8mad/<slug>/scope.md` (this file)
- `docs/8mad/<slug>/project-brief.md`
- `docs/8mad/<slug>/prd.md`
- `docs/8mad/<slug>/architecture.md`
- `docs/8mad/<slug>/epics.md`
- `docs/8mad/<slug>/edge-case-catalog.md`
- `docs/8mad/<slug>/confirm.md`

## Amendment rule

Scope changes are made here and re-run from step 2. A downstream document is
never edited to match a changed scope.
```

## Sufficiency check

```bash
f="docs/8mad/$SLUG/scope.md"
test "$(grep -cE '^\| S[0-9]+' "$f")" -gt 0 || echo "no in-scope rows"
test "$(grep -cE '^\| X[0-9]+' "$f")" -gt 0 || echo "no out-of-scope rows"
grep -q "Boundary test" "$f" || echo "no boundary test"
```

## Fail conditions

- **The problem statement names a solution** ("add Clerk", "use Convex") — it is a
  decision wearing a problem's clothes. Rewrite it as the user-visible gap.
- **An out-of-scope row has no signal** — it bounds nothing and will be crossed
  without comment.
- **An in-scope row has no observable** — it cannot be verified, so it cannot be
  cut either.
- **The scope has an "and also"** — a second problem has been appended. Split.
- **The file is written after the brief already exists** — the brief was written
  against an unstated scope, which is exactly the failure this step prevents.
