---
name: 8si
description: Run a recursive self-improvement loop — measure before, rank by evidence, test one variable, measure after, decide mechanically, log the result forever
trigger: /8si
tools: [read_file, write_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <slug> [what you think should improve]
---

# /8si — self-improvement loop orchestrator

## Inputs

- **SLUG**: `ARGUMENT 1` — lowercase kebab-case. It names the directory `.8si/<slug>/`, so
  a slug with a space or a capital silently writes a second loop beside the first.
- **QUESTION**: the rest of `ARGUMENTS` — what you believe is slow, expensive or
  wrong. Not a solution. A suspicion with a subject.
- **Repository at HEAD** — the only tree this loop measures. Not a copy, not a
  branch you have in mind, not last week's build.

```bash
SLUG="$1"; QUESTION="${*:2}"
case "$SLUG" in ""|*[!a-z0-9-]*) echo "8si: slug must be lowercase kebab-case"; exit 1;; esac
[ -n "$QUESTION" ] || { echo "8si: no improvement question given"; exit 1; }
```

## Why this exists

`/8mad` plans a thing. Its output is documents: brief, PRD, architecture, epics,
and a gate that traces every requirement to a command.

`/8dw` proves a change. Its output is a delta: a check that could go red, a fix,
and the same check run again.

Neither asks whether **the system got better**. `/8dw` proves a fix did not break
anything; it does not prove the fix was worth making. A suite going 78 → 82 says
four assertions now pass. It says nothing about whether the product is faster,
cheaper or more correct — and those are the only reasons an improvement loop
exists.

`/8si` is the loop above both. It picks the term with the largest headroom,
writes a claim that can fail, changes one variable, and applies a threshold that
was fixed before the experiment ran. The decision at the end is arithmetic, not
advocacy.

### The failure it prevents

**Improvement asserted by reading the diff instead of measuring the system.**

This repository carries the failure in its own committed data.
`benchmark-results.json` records `scripts/benchmark.ts` at 2199 tokens before and
1183 after — 46.2% fewer — and 0.0799s before against 15.86s after. The record
calls the ratio `"speedup": 198.4578`. It is not a speedup: `scripts/benchmark.ts:106`
computes `speedup: astTime / tradTime`, so 198 means the change is 198 times
slower. The same field name in `packages/memory/bench/vec-search.ts:151` is
`jsMs / vecMs`, where a value above 1 does mean faster.

Read as a diff, ast-first parsing is a 46% win. Read as a system, it trades a
number nobody waits on for a number everybody waits on. A loop that reads the
diff cannot tell those apart, and both are committed.

## What this step must produce

Seven artefacts, written in order by the step that owns each, plus one appended
log line. Each step reads exactly one predecessor and refuses to run without it.
The right-hand column is why the order is fixed: it is what the step cannot run
without.

| # | Command | Produces | Refuses without |
|---|---------|----------|-----------------|
| 1 | `/8si-baseline` | `.8si/<slug>/baseline.md` | the repository at HEAD |
| 2 | `/8si-signal` | `.8si/<slug>/signal.md` | `baseline.md`, and a numeric `Before:` |
| 3 | `/8si-hypothesis` | `.8si/<slug>/hypothesis.md` | `signal.md`, and a numeric `Headroom` column on the chosen row |
| 4 | `/8si-experiment` | `.8si/<slug>/experiment.md` | `hypothesis.md`, and numeric `A:` and `B:` plus a `Kill:` line |
| 5 | `/8si-measure` | `.8si/<slug>/measure.md` | `experiment.md` with a `Commit:`, and `baseline.md`'s `Command` and `Scope digest` |
| 6 | `/8si-decide` | `.8si/<slug>/decide.md` | `measure.md`, and numeric `After:` and `Noise:` |
| 7 | `/8si-log` | one line appended to `.8si/log.jsonl` | `decide.md`, and its `Decision:` |

```
baseline -> signal -> hypothesis -> experiment -> measure -> decide -> log
```

The chain is not a menu. A missing number anywhere upstream stops the run,
because a hypothesis built on a remembered baseline produces a measurement that
looks like evidence and is not.

### Artifact paths

```
.8si/<slug>/baseline.md      <- /8si-baseline      (step 1)
.8si/<slug>/signal.md        <- /8si-signal        (step 2)
.8si/<slug>/hypothesis.md    <- /8si-hypothesis    (step 3)
.8si/<slug>/experiment.md    <- /8si-experiment    (step 4)
.8si/<slug>/measure.md       <- /8si-measure       (step 5)
.8si/<slug>/decide.md        <- /8si-decide        (step 6)
.8si/log.jsonl               <- /8si-log           (step 7, append-only)
```

The log is shared across slugs and is the only artefact that survives the loop.
Everything under `.8si/<slug>/` is the working record of one experiment; the
log is the compounding record of all of them.

## Step 1 — Preflight

```bash
mkdir -p ".8si/$SLUG"
git log --oneline -5 -- ".8si/$SLUG" | cat
```

If that log returns commits, the slug already has a loop attached. It is a
re-run, not a new experiment: pass `REVISION=1` to step 1, and the loop starts
from a fresh baseline measured on today's tree. Never start a second experiment
inside an existing slug directory — the two baselines differ and the log cannot
tell them apart.

```bash
[ -z "$(git log --oneline -1 -- ".8si/$SLUG")" ] || [ "${REVISION:-0}" = "1" ] || {
  echo "8si: .8si/$SLUG already has history — pass REVISION=1 to re-baseline"; exit 1; }
```

## Step 2 — Execute, sequentially

Invoke each step as a Task, carrying the slug and the path of the artefact it
must consume. Do not let a step find its own input; pass the path and make it
read the file.

```bash
D=".8si/$SLUG"
need() { [ -s "$D/$1" ] || { echo "8si: $D/$1 missing or empty"; exit 1; }; }

need baseline.md       # after step 1
need signal.md         # after step 2
need hypothesis.md     # after step 3
need experiment.md     # after step 4
need measure.md        # after step 5
need decide.md         # after step 6
```

`-s` proves size, not sufficiency: a file holding only a title passes it. Each
step therefore states its own numeric check and refuses on an empty result — see
the refusal block at the head of every step file.

## Step 3 — The refusal rule

```bash
[ -s "$D/hypothesis.md" ] || {
  echo "8si: hypothesis.md missing or empty — run /8si-hypothesis first"; exit 1; }
grep -qE '^Kill:' "$D/hypothesis.md" || {
  echo "8si: hypothesis has no kill condition — an unfalsifiable claim is not a hypothesis"; exit 1; }
```

A step that proceeds without its input does not produce a weaker artefact. It
produces a plausible one, and the next step cannot tell the difference.

## Step 4 — Parallelism

**None.** An improvement loop is one metric, one tree, one variable. Two
experiments running at once change the same tree, and the second measurement
cannot be attributed to either. Reading may be delegated; measuring may not.

The one exception is a read-only survey of candidate terms inside step 2, and
even then the candidates come from commands that were already run.

## Step 5 — Progress

```
[8SI] Step N/7: <step> — <DONE|REFUSED|FAIL>
```

## Step 6 — Final report

```
8SI Complete
  Slug:       <slug>
  Chain:      <n>/7
  Metric:     <name>  (<unit>, <lower|higher> is better)
  Command:    <exact command run at both ends>
  Before:     <n>   (noise <n>)
  After:      <n>
  Delta:      <n>   (<n>% of before)
  Decision:   <KEEP|REVERT|RERUN>
  Revert:     <command>
  Log:        .8si/log.jsonl:<line>
  Compounded: <what the next loop starts from>
  Unproven:   <what this loop could not measure, and why>
```

`Unproven` is mandatory and may not be empty. If everything was measured, write
"none" — after checking, not before.

## Rules

1. **One metric per loop.** If two numbers moved, that is two loops. A change
   that improves two things and is measured on one of them has not been measured.
2. **No number reaches a report without a command that produced it on this run.**
   A recalled figure is a rumour with a decimal point.
3. **A step that cannot produce its number stops.** It does not write a stub: a
   heading passes `-s`, and every later step reads it as content.
4. **Never edit an earlier artefact to fit a later one.** If the signal step
   chose the wrong term, re-run from step 2 with `REVISION=1`, forward only.
5. **The kill condition is written before the experiment, and is not edited
   after.** A threshold chosen after the result is a description of the result.
6. **Cost is not evidence.** Hours spent, files touched and diff size appear
   nowhere in the decision arithmetic.
7. **Never rewrite the log.** A correction is a new line whose `supersedes`
   field names the line it corrects. A log you can edit is a log you cannot cite.
