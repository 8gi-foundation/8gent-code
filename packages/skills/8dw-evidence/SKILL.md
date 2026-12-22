---
name: 8dw-evidence
description: 8DW step — run the check or make the measurement, or say it cannot be done
trigger: /8dw-evidence
tools: [read_file, run_command]
argument-hint: <claim to test>
---

# /8dw-evidence

Produce evidence, or state plainly that you cannot.

## Rules

1. **No number reaches the report that no command produced in this run.** If a
   figure is recalled, either measure it now or leave it out. A remembered number
   presented as a measurement is the single most common way a correct fix gets
   blocked on a decision that was never real.
2. **Never print a secret.** Length, prefix, or `key present / absent`. Mask
   anything in `.env`, `*credentials*`, `*token*`, `*.json` containing a secret.
3. **Quote real output.** Trimmed, not reconstructed. If you paraphrased, say so.
4. **If the platform cannot test it, say that.** *"Cannot verify: this Forgejo
   build does not expose `two_factor_enabled` in `/api/v1/user`"* is a usable
   result. Silence is not.

## Verification ladder — pick the strongest available

| Claim | Strongest test |
|---|---|
| a fix works | reintroduce the defect, watch it go red, restore |
| a control is live | a caller, and the action present in the dispatch map |
| a value is correct | compare against its source of truth — the API, the spec |
| a config is applied | read the applied config, not the file |
| a permission is safe | the OS's own ACL tool — on Windows, `icacls`, never `ls -l` |
| a service is up | the request that proves it, not a port check |

## Output

Write `.8dw/evidence.md`, one block per claim:

```
### <claim>
Method:   <command>
Output:   <verbatim, masked>
Supports: <what this proves>
Does NOT prove: <the adjacent claim it looks like it supports>
```

The last line is mandatory. Most false confidence is a check that supports the
claim beside the one made.
