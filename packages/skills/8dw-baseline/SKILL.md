---
name: 8dw-baseline
description: 8DW step — establish a BEFORE measurement, or the fix is unattributable
trigger: /8dw-baseline
tools: [read_file, list_files, search_symbols, run_command]
---

# /8dw-baseline

Measure the tree **as it is**, before anything changes.

## Do

1. **Find the check that covers the change.** Not the check that is easiest to
   run — the one that reads the files being changed. Verify coverage before
   trusting output:
   ```bash
   # does the project's own config include the path being changed?
   grep -rn "include\|testMatch\|testDir" tsconfig.json vitest.config.* jest.config.* 2>/dev/null
   ```
   **If the config does not include the path, the check is not evidence.** Say so
   and find a check that does, or run the compiler directly at that file.

2. **Run it, unmodified.** Paste the command and the real output. Record exact
   pass/fail/error counts — not a rounded summary.

3. **Separate the pre-existing failures.** Anything red now is not yours. List it,
   so the fix step can be held to a delta and not to a green board.

4. **If the suite is fully red, say so and stop.** Nothing can be attributed.

## Output

Write `.8dw/baseline.md`:

```
# Baseline — <target>
Command:   <exact command>
Result:    <N> pass / <M> fail / <E> errors
Scope:     <which files this actually covers>
NOT covering: <files or behaviour this check cannot see>

Pre-existing failures (not attributable to any change here):
  - <test name>
  - ...

Cause of the pre-existing failures:
  <one line, with evidence — e.g. "EBUSY unlinking a POSIX /tmp path, this is Windows">
```

Pass the path to the next step. **Do not modify anything in this step.**
