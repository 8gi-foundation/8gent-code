---
name: 8dw-readpath
description: 8DW step — does the control have a caller, and does the code traverse it
trigger: /8dw-readpath
tools: [read_file, list_files, search_symbols, run_command]
argument-hint: <control name or file>
---

# /8dw-readpath

A control that is never invoked is not a control. Check both halves.

## Do

1. **Does anything call it?** Outside its own definition, its own test, and its own
   docblock.

   ```bash
   grep -rn "<symbol>" --include=*.ts . | grep -v node_modules \
     | grep -vE "<symbol>\.(test|spec)\.|^.*: *(\*|//)"
   ```

   A hit inside the same file, in a comment, or only in a spec is not a caller.

2. **Does the code traverse the point it sits at?** A rule in a policy table is
   inert unless the product path reaches the evaluator. Trace it:

   - find the evaluator — `evaluatePolicy`, `gate()`, a middleware
   - find what calls the evaluator
   - find the **map or dispatch** that decides which actions reach it
   - **is the action you are checking present in that map?**

   A rule that evaluates correctly in isolation, but whose action no caller raises, is
   not enforcement.

3. **For a value rather than a control: is it read at all?** Declared on every
   benchmark, read nowhere, is the same defect. `keywordThreshold` was.

## Output

```
# Read path — <control>
Declared at:   <file:line>
Callers:       <file:line, or NONE outside its own definition>
Traversed at:  <the dispatch, and whether the action is in the map>
Reached from:  <the product path that would hit it>
VERDICT: LIVE / UNREACHABLE / NO CALLERS / DECLARED BUT UNREAD
```

`UNREACHABLE` and `NO CALLERS` are findings, not clean results. Do not proceed to
a verdict step calling them verified.
