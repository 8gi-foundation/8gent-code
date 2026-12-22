---
name: 8gm-draft
description: 8GM step — write the spec, with every factual claim carrying its evidence
trigger: /8gm-draft
tools: [read_file, write_file, list_files, search_symbols, run_command]
argument-hint: <target> [prompt]
---

# /8gm-draft

Write the specification. Every factual claim in it carries the file, the line
and the command that showed it.

## Why this exists

The spec is what the goldfish reviews and what the controls adjudicate against.
A claim in it that cannot be cited is a claim the review cannot check and the
controls cannot decide — so it survives every round and lands in the
implementation as an assumption.

That is how "the control is green" ends up in a design when the control is
red, and how "we tested it" ends up in a design when no test was run. The spec
is where an unverified claim does its damage: everything downstream reads it.

So the rule is narrow and mechanical. **A claim is either cited or marked as a
question.**

## Do

1. **Read the context** (`.8gm/context.md`) and the framing
   (`.8gm/brainstorm.md`). The context is what is known; the framing is what
   the human confirmed.

2. **Describe the shape.** The components, the boundaries between them, and
   what each one owns. A reader who has never seen the tree should be able to
   draw it.

3. **Name the interfaces**, concretely: the signature, the data, the error
   cases. "The control runs the check" is not an interface; the command, the
   path and the exit code are.

4. **Name the failure modes** you are designing against, and what the design
   does about each. If a failure mode has no answer in the design, it is a hole
   in the design, and it belongs in the spec as an open question rather than as
   a silence.

5. **Cite every factual claim**, inline, in this form:

   ```
   The runner's registration secret lives in `<path>` — `ls -l` shows mode 600.
   ```

   The claim, the artefact, and the command. A claim about the tree's behaviour
   ("the control runs hourly") cites the control's own record and the commit it
   judged.

6. **Name the checks that will decide this.** For each invariant, the command
   that will hold it. If you cannot name one, that invariant is not
   checkable, and the design has a hole where a check should be.

7. **Mark the gaps.** Anything you could not cite goes under open questions,
   with what would settle it.

## Output

Write `.8gm/spec.md`:

```
# Spec — <target>
Context commit: <sha>
Framing commit: <sha>

## The shape
<components, boundaries, ownership>

## Interfaces
<signature, data, error cases>

## Failure modes and what the design does
  - <mode> → <response>

## Invariants and their checks
  - <invariant> — `<command>`

## Claims
  - <claim> — <artefact:line> (<command>)
  - <question> — <what would settle it>

## Open questions
  - <question>
```

The spec names the commit it was written against. A review of a spec that does
not is a review of nothing.

Pass the path to the next step.
