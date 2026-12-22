---
name: 8gm-review-loop
description: 8GM step — draft, review and resolve in a loop, until the review is clean or the bound is hit
trigger: /8gm-review-loop
tools: [read_file, write_file, edit_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <target> [max rounds]
---

# /8gm-review-loop

Run draft → review → resolve until the review is clean, or the bound is hit.

## Why this exists

A review that finds nothing the first time has usually not been given a chance
to find something: the draft changed under it, or the questions were not the
right ones. So the loop repeats, and each round's goldfish sees the **current**
draft.

The bound is not a formality. A loop that runs until it is happy is a loop that
never ends, and the usual way it ends is that the reviewer is given the
author's reasoning "to help" — which removes the only instrument the round had.

**Hitting the bound is a finding about the spec**, not a failure of the loop.
Record it as one, with the round it stopped at and what was still open.

## Do

1. **Set the bound** — `ARGUMENT 2`, default **3 rounds**. Write it down
   before the first round. A bound chosen afterwards is not a bound.

2. **Each round, in order:**

   - `/8gm-draft` — revise the spec with the last round's findings worked in
   - `/8gm-review` — five blind phases against the current spec
   - `/8gm-resolve` — work what survived

   The goldfish in round 2 sees round 1's **findings**, because the spec now
   reflects them — but not the reasoning that produced them.

3. **Stop when the review is clean.** A round whose five phases produce no
   surviving findings ends the loop. Say so and name the round.

4. **Stop at the bound** and write up what is still open. Do not run a round
   past the bound, and do not reduce the bound to make the loop finish.

5. **After the last round**, re-run the project's checks and record the counts
   against the baseline from `/8gm-bootstrap`.

6. **Leave the tree clean** of half-finished work: either the round's changes
   are committed, or they are reverted and recorded.

## Output

Write `.8gm/review-loop.md`:

```
# Review loop — <target>
Bound:    <n> rounds
Stopped:  clean at round <n> | bound reached at round <n>

## Round 1
Draft commit:   <sha>
Review:         .8gm/review.md (<n> findings, <n> survived)
Resolved:       <n> fixed, <n> accepted, <n> escalated
...

## Still open at the bound
  - <finding> — <what is blocked it>

## Checks
Command: <exact command>
Before:  <N> pass / <M> fail
After:   <N> pass / <M> fail
```

Pass the path to `/8gm-drift`.
