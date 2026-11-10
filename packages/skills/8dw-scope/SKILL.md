---
name: 8dw-scope
description: 8DW step — what is under test, and does the check actually cover it
trigger: /8dw-scope
tools: [read_file, list_files, search_symbols, run_command]
argument-hint: <target>
---

# /8dw-scope

Establish the coverage boundary **before** running anything. Most false
"verified" claims are a check that read a different set of files than the change.

## Do

1. **List the files the change touches.**

2. **Find the checks, and what each one actually reads.**
   ```bash
   # test discovery config
   grep -rn "include\|exclude\|testMatch\|testDir\|roots" \
     tsconfig.json vitest.config.* jest.config.* bunfig.toml 2>/dev/null
   ```
   A config whose `include` does not cover the changed path means the typecheck
   and the test run **cannot see the change**. That is a finding, not a footnote.

   Real instance: `bun run typecheck` was cited as evidence for edits under
   `benchmarks/`, which `tsconfig.json` includes only `apps/**` and `packages/**`.
   The error count was identical before and after — the check was reading a
   different set of files. Per-file `tsc` found a real bug immediately.

3. **Find the check that *does* cover the change**, and prove it does, by making it
   fail on a trivial deliberate error in that file. A check that cannot go red
   covers nothing.

4. **Note the platform boundary.** Tests asserting on rendered HTML, or writing to
   a POSIX path, do not cover Windows. State it rather than counting the failures
   as signal.

## Output

```
# Scope — <target>
Files changed:  <list>
Checks run:     <command> -> covers <paths>
NOT covering:   <paths, and which check would>
Platform notes: <what this platform cannot exercise>
Defect to reproduce: <command + wrong output>
```

**Do not modify anything in this step.**
