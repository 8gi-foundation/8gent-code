---
name: 8gm-resolve
description: 8GM step — work the review's findings: fixed, or accepted with a reason
trigger: /8gm-resolve
tools: [read_file, write_file, edit_file, list_files, search_symbols, run_command]
argument-hint: <review path>
---

# /8gm-resolve

Work the findings from `/8gm-review`. Every one ends in exactly one of three
states: **fixed**, **accepted with a reason**, or **escalated**.

## Why this exists

A finding that is neither fixed nor refused disappears. It sits in a document,
and the next reader cannot tell whether it was decided or lost — which is
exactly how the same failure comes back a month later wearing a different
number.

Accepting a finding is a decision, and it needs a reason that survives the
person who made it. "Not applicable" is not a reason; "the control already
covers this at `scripts/check-x.mjs:40`, so the change would duplicate it" is.

## Do

1. **Read the review** (`.8gm/review.md`) and the spec. Take the findings that
   survived the control check. The dropped ones are already decided — leave
   them.

2. **Work each finding**, one at a time, in the order the review listed them.
   For each:

   - **Fix it** in the code or the spec, then re-run the check that covers it.
     Record the command and its result.
   - **Accept it** with a reason that names the artefact that settles it. The
     reason must be checkable by someone who was not here.
   - **Escalate it** when it cannot be worked or refused without a decision
     only the human can make. Escalating is a legitimate outcome and it is
     recorded as one.

3. **Do not weaken a check to make a finding go away.** If a finding says the
   check cannot detect the defect, the fix is a better check, not a smaller
   claim. A control that was made to pass is the defect.

4. **Re-run the project's checks** after the fixes and record the real counts.
   The before counts came from `/8gm-bootstrap`; a fix is attributable only
   against that baseline.

5. **Re-check the fixed findings against the controls**, the same way the
   review did. A fix that contradicts a control's verdict is not a fix.

## Output

Write `.8gm/resolve.md`:

```
# Resolve — <review path>
Spec commit:   <sha>
Started at:    <sha>

## Fixed
  - [F1] <finding> — <file:line>
      check: <command> → <result>

## Accepted
  - [F2] <finding> — <reason, with the artefact that settles it>

## Escalated
  - [F3] <finding> — <what decision is needed, from whom>

## Checks after the fixes
Command:  <exact command>
Before:   <N> pass / <M> fail   (from .8gm/context.md)
After:    <N> pass / <M> fail
```

Pass the path to `/8gm-review-loop` or `/8gm-drift`.
