---
name: 8gm-review
description: 8GM step — review a draft with five goldfish phases, each blind, each finding cited
trigger: /8gm-review
tools: [read_file, write_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <spec path>
---

# /8gm-review

Review the draft with **five goldfish phases**. Each phase is a fresh context
that has the draft and nothing else: not the elephant's reasoning, not the
previous phase's findings.

## Why this exists

A reviewer that has read the author's reasoning reads the author's conclusions.
That is not a hypothesis, it is the failure this step exists to prevent: the
same mind that wrote the change is the mind that approved it, and the approval
carries no more information than the writing did.

So the phase boundary is the instrument. A goldfish gets:

- the **draft** (`.8gm/spec.md`),
- the **question** its phase asks,
- the **target** (path, branch, issue).

It does **not** get the brainstorm, the elephant's reasoning, the design
discussion, or the previous phase's findings. Passing any of those converts the
phase into a rubber stamp, and the rubber stamp is worse than no review because
it is recorded as a review.

## Do

1. **Read the draft and fix the questions.** The five phases, in order:

   | Phase | The question it asks |
   |---|---|
   | 1. Initial Zoom Out | Does this belong here at all? What is the smallest thing that would work? |
   | 2. Comprehension | Can a reader with no context understand this? What is undefined, implied, or assumed? |
   | 3. Design Critique | Is the shape right? What breaks under it? What does it make impossible? |
   | 4. Intermediate Zoom Out | What did phases 1–3 change? Is the whole thing still the right thing? |
   | 5. Implementation Readiness | Can this be built? Can it be checked? What would a check that could not detect the defect look like? |

2. **Spawn one agent per phase, in sequence, each with a blank context.** Give
   each agent the draft, the target, and exactly one question. Write the
   question into the prompt; do not summarise the draft for it.

   Phases are sequential, and phase 4 asks about the phases before it — so it
   may read phases 1–3's **output**, but not the elephant's reasoning. Reading a
   previous phase's findings is how phase 4 becomes an echo.

3. **Make every finding cite something.** A finding without a citation is a
   hunch. It must name the file and line it is about, or the command whose
   output shows it. Record the commit the draft was written against; a finding
   about a different commit is about a different draft.

4. **Check each finding against the controls before accepting it.** The
   controls are the third party. Read the recorded verdicts:

   ```bash
   node scripts/control-evidence.mjs --check
   node scripts/check-loop-liveness.mjs
   ```

   A finding that says a control is wrong has to name the commit that shows
   it. If it cannot, the finding is dropped — not softened, not filed with a
   caveat. Dropped.

5. **Say which phase produced which finding.** A finding with no phase behind
   it did not come from the protocol.

6. **Report the count.** How many findings did each phase produce, and how many
   survived the control check. A phase that produced nothing is a result: it
   means the draft answered that question. Do not re-run it to get more.

## Output

Write `.8gm/review.md`:

```
# Review — <spec path>
Draft commit:   <sha the draft was written against>
Controls at:    <sha the control verdicts were read at>

## Phase 1 — Initial Zoom Out
Findings: <n> (<n> survived the control check)
  - [F1] <finding> — <file:line or command>
  ...

## Phase 2 — Comprehension
...

## Dropped by the control check
  - <finding> — <why: no commit, or contradicted by control X>

## Verdict
<clean | N findings to work>
```

**Do not modify the draft in this step.** Resolution is `/8gm-resolve`.
