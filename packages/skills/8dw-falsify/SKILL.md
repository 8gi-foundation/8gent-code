---
name: 8dw-falsify
description: 8DW step — prove the check can FAIL on the real defect, before fixing it
trigger: /8dw-falsify
tools: [read_file, write_file, edit_file, run_command]
argument-hint: <defect description>
---

# /8dw-falsify

**The step that makes a fix mean something.**

A test that was green before and green after proves the test runs. It does not
prove the test covers the defect.

## Do

1. **State the defect precisely** — the observable wrong behaviour, and the
   command that shows it.

2. **Find the check that should catch it.** If none exists, that is the finding:
   say so, and the fix step includes writing one.

3. **Reintroduce the defect.** Change the code back to the broken form — the old
   expression, the old path, the removed guard. Do not simulate it with a mock
   that cannot fail.

4. **Run the check. It must go red.** Capture the output.

5. **Restore. Confirm green again.**

## If it does not go red — stop

**This is the most valuable outcome of the whole workflow.** It means the check
does not cover the defect, and any later green is noise. Report:

- the defect
- the check that was supposed to catch it
- **that it did not**, with both outputs
- what a check would have to look at to catch it

A real instance: a proposed fix was `chmod 600` on a credential file. The
platform was NTFS, where `chmod` is a no-op. The mode string shown by the shell
was emulated, the real ACL had no `Everyone` entry at all, and the "fix" would have
changed nothing while reporting success.

## Output

Write `.8dw/falsify.md`:

```
# Falsification — <defect>
Defect:      <observable wrong behaviour>
Check:       <command>
With defect reintroduced:  <output — must be red>
Restored:                  <output — must be green>
VERDICT: the check CAN fail on this defect
```

If it cannot, `VERDICT: the check does NOT cover this defect` and stop the
workflow. Do not proceed to fix on a check that cannot detect the thing.
