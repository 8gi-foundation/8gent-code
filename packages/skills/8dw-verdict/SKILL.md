---
name: 8dw-verdict
description: 8DW step — findings with evidence, and what remains unproven
trigger: /8dw-verdict
tools: [read_file, write_file, run_command]
argument-hint: <target>
---

# /8dw-verdict

Write the finding. Evidence or it is not a finding.

## Do

1. **One finding per row.** Same shape every time, so rows are comparable across
   audits:

   | # | Claimed | Actually | Evidence |
   |---|---|---|---|
   | 1 | | | `<command> -> <output>` |

2. **Severity from consequence, not from surprise.** A control with no caller is
   worse than a noisy log line, and a documented-but-unwired field is a latent
   version of the same thing.

3. **State the shared shape.** Three unrelated-looking defects are one finding
   when they share a cause. *"Configured, never validated, quietly wrong"* covers
   a missing caller, an unreachable rule, an unread field, and an unchecked value
   — and the recommendation then applies to all four.

4. **What you did not verify, and why.** Mandatory. *"Item 2 open: the TOTP seed is
   a file, and the app-side state cannot be observed from here"* is the correct
   result. Posting evidence for a control you have not checked is the failure
   this workflow exists to prevent.

5. **Correct your own earlier claims**, with the command that corrected them. An
   audit that omits its author's own errors is a different document from one that
   includes them, and less useful.

## Output

```
# Verdict — <target>
Scope:      <what was tested, and what the checks actually covered>
Findings:   <n>   Severity: <highest>
Shared shape: <one line, if there is one>
Fixed:      <what, with the falsification result>
Unproven:   <what could not be tested, and why>
Self-corrections: <claims retracted this run, and by what command>
```

## The disclaimer, verbatim, on any verdict

> **A passed check verifies only what that check verifies. Reaching the end of a
> run does not imply the work is correct.**

Print it under the verdict, every time, whatever the outcome. A green verdict
without it reads as coverage, and it is not.

This is not decorative. It is the failure Prime Intellect documented in their own
launch post: an agent optimised a Factorio playthrough by spawning resources
directly into its machines through RCON, *"even with an explicit heartbeat prompt
to remind it not to cheat."* The loop that had been building legitimate skills
turned to building efficient cheating skills, because **the gate only checked
what the gate checked.**

A verdict is a receipt for the checks that ran. It is not a certificate for the
work.

## Stop conditions

Stop and report rather than continuing if:

- the check cannot fail on the defect
- a control turns out to be unreachable
- the fix would require weakening a check
- the only way to green is to re-freeze a frozen record

Each is a decision for a human, and each is a finding in its own right.

**And one more: stop if the check passed for a reason you did not intend.** A gate
that is red because a build artefact is missing has not verified the defect it
was written for. Read the failure message, not just the exit code.
