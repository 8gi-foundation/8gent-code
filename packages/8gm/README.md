# 8GM — the Infinity Goldfish Model

A **meta-harness**: one bundle that installs into any agent harness, rather
than a set of commands bound to one.

## The two creatures

| | **elephant** | **goldfish** |
|---|---|---|
| context | the whole tree, the history, the measurements | none — a fresh context with the artefact alone |
| job | draft, and cite the evidence for every claim | find what the draft got wrong |
| memory of the reasoning | all of it | none of it |
| claims it may make | only those it can cite a command for | only those it can cite an artefact for |

The split is the point: the same mind that wrote a change is the mind that
reviewed it, and it knows what it meant — so it reads what it wrote as meaning
that.

## The infinity

A goldfish is **not one reviewer**. It is a stateless kind, and there is no
fixed number of them. The stream ends on **convergence** — a full round that
produces no new surviving finding — not on a round count, and never on the
reviewer being satisfied.

And because each goldfish is blind to the others, **agreement is evidence**:

> two independent reviewers reaching the same objection is not two findings,
> it is one finding with two witnesses

A single reviewer can be wrong, unlucky, or reading the spec in a way the
author never intended. The same objection, reached by a reviewer with no
memory of the first, means the objection is **structural**.

## The third party: the controls

A blank-slate reviewer is a good instinct and a weak instrument. It can catch a
blind spot, but it cannot **prove** a fact, and its claims arrive with no
provenance — the same defect, one context over.

So the controls adjudicate. They are executable, and each verdict names the
commit it judged. A goldfish finding that contradicts a control's recorded
verdict is not a finding against the code — it is a finding against the
review. That is checkable, and it is what makes a review reproducible rather
than merely second-opinioned.

Each goldfish also sees the one context that is **not** the author's
reasoning: the verdict history — every control's recorded verdict and the
commit it judged. What the project has already *concluded*, which is a
different thing from what anyone *meant*, and which grows without bound.

## What is in the bundle

```
plugin.json   the portable manifest (the agent-plugins.org schema)
agents/       the roles: the elephant, and the goldfish
skills/       the procedures, in the harness's own form
```

The skills are canonical — they live once, under `packages/skills/8gm*/`, and
`scripts/render-commands.ts` writes them into a harness's command form. This
packager adds the other two thirds, and the layouts a harness expects.

## Installing

```bash
# the portable bundle
bun scripts/package-8gm.ts --out ~/.8gm

# a Claude Code layout: manifest, agents and commands
bun scripts/package-8gm.ts --out ~/.claude --harness claude

# plain prompts, for a harness that takes a prompt rather than a command
bun scripts/package-8gm.ts --out ~/.codex --harness prompt

# check a copy without writing
bun scripts/package-8gm.ts --out ~/.claude --harness claude --check
```

## The commands

| Command | What it does |
|---|---|
| `/8gm-bootstrap` | capture the context: the tree, what the controls say, what is claimed but not measured |
| `/8gm-brainstorm` | frame the change with the human: problem, boundary, invariants, falsifier |
| `/8gm-draft` | write the spec, every factual claim carrying its evidence |
| `/8gm-review` | one round of the goldfish: the five default questions, each blind, each finding cited |
| `/8gm-resolve` | fixed, accepted with a reason, or escalated |
| `/8gm-review-loop` | draft → review → resolve, until clean or the bound |
| `/8gm-infinity` | the unbounded stream, ending on convergence rather than on a count |
| `/8gm-drift` | the spec against the tree now, measured in both directions |

## What this does not do

It does not make the repository's own code trusted. A malicious commit can
still write a false verdict. What the model removes is the escalation: from
"a bad dependency in a control's test suite" to "the factory's keys and the
forge's runner secrets".

That is the whole trade. Everything else is arrangement.
