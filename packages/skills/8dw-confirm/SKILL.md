---
name: 8dw-confirm
description: 8DW step — re-run the baseline command and report only the delta
trigger: /8dw-confirm
tools: [read_file, run_command]
argument-hint: <baseline path> <fix sha>
---

# /8dw-confirm

Re-run the **exact** command from the baseline, on the fixed tree, and report the
delta. The delta is the only claim you are permitted to make.

## Do

1. **Run the same command.** Not a similar one. A different runner is a different
   measurement and cannot be compared.

2. **Compare against the baseline file, field by field:**

   | | baseline | now | verdict |
   |---|---|---|---|
   | pass | | | |
   | fail | | | |
   | errors | | | |

3. **Verdicts, precisely:**
   - `FIXED` — the specific failing assertions now pass, and no new failure appeared
   - `PARTIAL` — some pass, some do not
   - `REGRESSION` — a previously passing test now fails. **This is a failure
     regardless of intent.** Stop and report.
   - `INCONCLUSIVE` — the counts moved for reasons unrelated to the fix (flaky,
     ordering, environment). Say which, and why it is not attributable.

4. **Re-verify the specific defect, not just the count.** Paste the before and
   after for the exact behaviour that was wrong. A count going 78 → 82 does not
   tell anyone the defect is fixed; the behaviour does.

## Output

```
# Confirm — <target>
Command:  <identical to baseline>
Baseline: <N> pass / <M> fail
Now:      <N> pass / <M> fail

The defect, before:
  <command> -> <wrong output>
The defect, after:
  <command> -> <right output>

New failures introduced: <none | list>
VERDICT: FIXED
```

If the fix touched behaviour rather than a crash, also re-run the **falsification
check** and show the defect is still caught if the change is reverted.
