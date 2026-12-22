---
name: 8gm-infinity
description: 8GM step — review in an unbounded stream of stateless reviewers, ending on convergence rather than on a count
trigger: /8gm-infinity
tools: [read_file, write_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <spec path> [question rotation]
---

# /8gm-infinity

Review the spec by **streaming stateless reviewers** at it until the review
**converges** — not until a round count is reached.

## Why this exists

`/8gm-review` runs five fixed phases. That is a good shape for a review you
want to *read*: five questions, five answers, one document. But a fixed number
of reviewers is a claim about how many objections a spec attracts, and nobody
knows that number. Five phases can miss the sixth objection, and the sixth is
not less real for arriving late.

The alternative — "keep reviewing until it is clean" — is worse, and this step
exists because it is the obvious thing to reach for. A loop that ends when the
reviewer is satisfied ends when the reviewer learns to be satisfied, and the
usual way it learns is by being given the author's reasoning "to help", which
removes the only instrument the round had. **The bound is not a formality.**

So the infinity is real but not unbounded-in-time: it terminates on
**convergence**, and it terminates on evidence.

> two independent reviewers reaching the same objection is not two findings,
> it is one finding with two witnesses

That is the whole idea. A single reviewer can be wrong, or unlucky, or reading
a spec in a way the author did not intend. The same objection, reached by a
reviewer that had no memory of the first, is a different kind of fact: it is
the spec attracting the same objection twice, which means the objection is
**structural** rather than a matter of taste.

And each reviewer gets the one context that is not the author's reasoning:
**the verdict history**. Every control's recorded verdict and the commit it
judged. That is the record of what this project has already decided, and it
is unbounded in a way the spec's own history is not — it is what the
*controls* concluded, not what anyone meant.

## Do

1. **Read the artefact** (`.8gm/spec.md`) and fix the questions. The
   `/8gm-review` phases are the default rotation, and they are a good one:
   Initial Zoom Out, Comprehension, Design Critique, Intermediate Zoom Out,
   Implementation Readiness. Take a different rotation if the artefact calls
   for it, and say which.

2. **Seed the stream.** Each reviewer is spawned blind, and gets:

   - the **artefact** (`.8gm/spec.md`),
   - **one question** from the rotation,
   - the **verdict history** — the controls' recorded verdicts and the commits
     they judged:

     ```bash
     node scripts/control-evidence.mjs --check
     node scripts/check-loop-liveness.mjs
     ```

   It does **not** get the elephant's reasoning, the brainstorm, or any earlier
   reviewer's findings. Two reviewers must not be able to anchor each other —
   that is what makes agreement mean anything.

3. **Deduplicate by substance, not by wording.** Two findings are the same
   finding when they point at the same thing, even if they are phrased
   differently. A duplicate is **strengthened**, not repeated: it is recorded
   once, with the number of independent witnesses.

4. **Check every finding against the controls before accepting it**, exactly as
   `/8gm-review` does. A finding that says a control is wrong has to name the
   commit that shows it. If it cannot, it is dropped.

5. **Converge.** A round is complete when every reviewer in it has returned.
   The stream ends when a full round produces **no new surviving finding** —
   that is convergence. Record which round it was and how many reviewers ran
   in it.

6. **If it does not converge, that is the finding.** A spec that keeps
   attracting the same objection has an objection it has not answered. Say so,
   name the objection, and stop — do not keep spawning reviewers hoping for a
   cleaner round. Ten rounds that produce the same objection is one finding,
   and it is a finding about the spec.

7. **Report the distribution.** How many reviewers ran, how many distinct
   findings, and how many had more than one witness. The witness count is the
   signal: an objection with four independent witnesses is a different claim
   from one with a single witness.

## Output

Write `.8gm/infinity.md`:

```
# Infinity review — <spec path>
Spec commit:    <sha>
Verdicts at:   <sha>
Rotation:      <the questions, in order>
Ended:         converged at round <n> | did not converge after <n> rounds

## Findings
  - [I1] <finding> — <artefact:line or command>
      witnesses: <n> independent reviewers
      control check: <passed | dropped: why>

## Objections that recurred
  - <finding> — reached by <n> reviewers, each blind to the others

## Did not converge
  - <the objection that kept coming back>

## Distribution
Reviewers spawned: <n>
Distinct findings:  <n>
With >1 witness:    <n>
```

**Do not modify the spec in this step.** Resolution is `/8gm-resolve`.
