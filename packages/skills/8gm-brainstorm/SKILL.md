---
name: 8gm-brainstorm
description: 8GM step — frame the change with the human: the problem, the boundary, the invariants, the falsifier
trigger: /8gm-brainstorm
tools: [read_file, write_file, list_files, run_command]
argument-hint: <target> [prompt]
---

# /8gm-brainstorm

Frame the change **with the human**, before anything is specified. The output
is a framing, not a design.

## Why this exists

The failure this prevents is the spec that answers a question nobody asked.
An agent handed an issue will produce a thorough, plausible design for the
issue's problem — which is not always the problem, and is often a larger one.

So the framing comes first and it comes from the human. The elephant's job at
this stage is to **ask**, not to propose. The boundary is what the change must
not touch; the invariants are what must remain true; the falsifier is the thing
that, if it happened, would prove the change wrong.

**A change with no falsifier is a change with no reviewable outcome.** If you
cannot say what would show it failed, there is nothing for the goldfish to
check and nothing for the controls to decide.

## Do

1. **Read the context** (`.8gm/context.md`) and the target. Do not re-derive
   what the bootstrap already measured.

2. **State the problem in one sentence**, and have the human correct it. The
   correction is the point of this step; a framing the elephant wrote alone
   will be the elephant's framing forever.

3. **Name the boundary.** What the change must not touch. Write it as the
   things that would break if it did.

4. **Name the invariants.** What must remain true after the change — and for
   each one, how you would check it.

5. **Name the falsifier.** The concrete observation that would prove the
   change wrong. One sentence. If there is none, say that, and treat it as the
   first finding.

6. **Name the smallest thing that would work.** The review's first phase asks
   this again, blind. Answering it now means the elephant's answer is on
   record and the goldfish's answer can differ from it — which is the point.

7. **List the open questions.** The things that must be resolved before a
   design can be chosen. Each one is a question, not an assumption.

## Output

Write `.8gm/brainstorm.md`:

```
# Brainstorm — <target>
Context commit: <sha>

## The problem
<one sentence, confirmed by the human>

## The boundary
  - <what the change must not touch>

## The invariants
  - <invariant> — <how it would be checked>

## The falsifier
<the observation that would prove this wrong>

## The smallest thing that would work
<...>

## Open questions
  - <question>
```

Pass the path to the next step. **Do not specify a solution in this step.**
