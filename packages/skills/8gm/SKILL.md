---
name: 8gm
description: Draft a change with an elephant, review it with an unbounded stream of goldfish, and let the controls adjudicate
trigger: /8gm
tools: [read_file, write_file, edit_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <target> [prompt]
---

# /8gm — the Infinity Goldfish Model

## Why this exists

The same mind that wrote a change is the mind that reviews it. It knows what it
meant, so it reads what it wrote as meaning that — and every review it produces
is a confirmation with extra steps. This is not a style problem. It is the
mechanism behind the failure this factory keeps meeting:

> an agent reports a change as verified when the check could not have detected
> the defect

`bun run typecheck` cited as evidence for edits under `benchmarks/` — a
directory `tsconfig.json` does not include. The number was identical before and
after because it read a different set of files. A "343-line diff" asserted with
no command behind it; the files were byte-identical. Every one of those is the
author reviewing itself.

**The elephant and the goldfish** split the two roles in a way that does not
split the evidence. The elephant holds the whole context — the tree, the
history, the decisions, the measurements — and drafts. The goldfish holds
**nothing**: a fresh context that sees the artefact and nothing of the
reasoning, so it cannot confirm what it has not checked.

The goldfish is not the whole answer either, and this is where **8GM differs
from the model it is named after**. A blank-slate reviewer is a good instinct
and a weak instrument: it can catch a blind spot, but it cannot *prove* a fact,
and its own claims arrive with no provenance — the same defect, one context
over. So in 8GM the third party is the **controls**: executable checks that
already name the commit they judged.

> the elephant drafts, the goldfish reviews, the controls adjudicate

A goldfish finding that contradicts a control's recorded verdict is not a
finding against the code — it is a finding against the review. That is
checkable, and it is what makes a review reproducible rather than merely
second-opinioned.

## The two roles

| | **elephant** | **goldfish** |
|---|---|---|
| context | the full tree, the history, the measurements | none: a fresh context with the artefact alone |
| job | draft, and cite the evidence for every claim | find what the draft got wrong |
| memory of the reasoning | all of it | none of it |
| claims it may make | only those it can cite a command for | only those it can cite an artefact for |

The goldfish is spawned per phase, with no memory of the elephant's reasoning
and no memory of the previous phases. That is the whole mechanism: a reviewer
that has read the author's reasoning will read the author's conclusions.

## The steps

| Step | What it does |
|---|---|
| `/8gm-bootstrap` | capture the context: the tree, what the controls currently say, what is claimed but not measured |
| `/8gm-brainstorm` | frame the change with the human: the problem, the boundary, the invariants, what would falsify it |
| `/8gm-draft` | write the spec, with every factual claim carrying its evidence |
| `/8gm-review` | five goldfish phases, each a fresh context, each finding cited |
| `/8gm-resolve` | work the findings: fixed, or accepted with a reason |
| `/8gm-review-loop` | draft → review → resolve, until the review is clean or the bound is hit |
| `/8gm-infinity` | review in an unbounded stream of stateless reviewers, ending on **convergence** rather than on a count |
| `/8gm-drift` | the spec against the tree now: which claims the code has overtaken |

The order is the dependency, not a preference: the draft cites evidence the
bootstrap captured, the review cites the draft, the resolve works the review,
and the drift report compares the spec to what the controls say **now**.

## The infinity gold

`/8gm-review` is five fixed phases, which is a good shape for a review you
want to *read* — but five is a claim about how many objections a spec attracts,
and nobody knows that number. Five can miss the sixth, and the sixth is not
less real for arriving late.

So `/8gm-infinity` streams reviewers at the artefact instead of counting
phases. Each is blind, as before, and each sees the one context that is **not**
the author's reasoning: **the verdict history** — every control's recorded
verdict and the commit it judged. That is what the project has already
concluded, which is a different thing from what anyone meant.

The stream ends on **convergence**: a full round that produces no new surviving
finding. Not after N rounds — an N that is chosen afterwards is not a bound.

And the signal is the witness count:

> two independent reviewers reaching the same objection is not two findings,
> it is one finding with two witnesses

A single reviewer can be wrong or unlucky. The same objection, reached by a
reviewer that had no memory of the first, means the objection is
**structural**. Ten rounds that produce the same objection is one finding, and
it is a finding about the spec — not a licence to keep going.

## Variables

- **TARGET**: `ARGUMENT 1` — the path, branch, issue or change the work concerns
- **USER_PROMPT**: the rest of `ARGUMENTS` after the target

## The rules that make it 8GM and not a rebrand

1. **The elephant cites; the goldfish does not guess.** A factual claim in a
   draft carries the file, the line, and the command that showed it. A claim
   that cannot be cited is a question, not a fact — mark it as one.
2. **The goldfish is spawned blind.** A review phase gets the artefact and the
   question. It does not get the elephant's reasoning, and it does not get the
   previous phase's findings. Passing either one converts the phase into a
   confirmation.
3. **The controls adjudicate.** Before a finding is accepted, check it against
   the recorded verdict in `~/.8gent/controls/`. A finding that says a control
   is wrong, and cannot name the commit that shows it, is dropped.
4. **A drift report is measured.** "The spec no longer matches the tree" is a
   claim; the spec's claims against the tree's current control verdicts is a
   measurement. Do the second one.
5. **The loop stops.** A review that does not converge is a finding about the
   spec, not a licence to keep going. Hit the bound and say so.
6. **An infinity ends on convergence, never on comfort.** The stream stops when
   a full round produces no new surviving finding — and when it does not
   converge, the recurring objection is the finding. Recording how many
   independent reviewers reached a finding is the point; a finding with one
   witness and a finding with four are different claims.

## Output

Everything lands under `.8gm/` in the target tree:

```
.8gm/context.md      what the bootstrap captured
.8gm/brainstorm.md   the framing
.8gm/spec.md         the draft, with its citations
.8gm/review.md       the five phases and their findings
.8gm/resolve.md      what was worked, what was accepted, what was escalated
.8gm/infinity.md     the streamed review, and its witness counts
.8gm/drift.md        the spec against the tree now
```

Each file names the commit it was written against. A review that cannot name
one is not reviewable later.

## The bundle

These nine skills are the procedures. The **bundle** is the harness: the
manifest, the agents that carry the roles, and the skills rendered into
whatever form the harness takes.

```
packages/8gm/plugin.json     the portable manifest (the agent-plugins.org schema)
packages/8gm/agents/         the elephant, and the goldfish
packages/8gm/README.md       what this is and how to install it
scripts/package-8gm.ts       the packager
```

```bash
bun scripts/package-8gm.ts --out ~/.8gm                        portable bundle
bun scripts/package-8gm.ts --out ~/.claude --harness claude   a plugin layout
bun scripts/package-8gm.ts --out ~/.claude --harness agents    a personal harness
bun scripts/package-8gm.ts --out ~/.8gm --check                compare, write nothing
```

The agents are the part a harness needs that commands cannot give it. Written
as prose inside a command, the goldfish's mandates are advice to whoever reads
the command. Written as an agent definition, they are that agent's
constitution — and they hold in every harness that can spawn a sub-agent.
