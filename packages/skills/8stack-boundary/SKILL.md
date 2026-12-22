---
name: 8stack-boundary
description: 8STACK step — does this cross a boundary, does the crossing deny by default, and is the control actually read
trigger: /8stack-boundary
tools: [read_file, list_files, search_symbols, run_command]
---

# /8stack-boundary

## Inputs

- **TARGET**: the path, branch, or issue under test
- **CONTEXT**: layers and files from `/8stack-scope`

## The two questions

1. **Does this cross a boundary?** process, container, filesystem, network.
2. **If there is a control, is it read by the decision point?**

## Part 1 — enumerate the crossings

```bash
grep -rn "spawn\|spawnSync\|Bun\.spawn\|exec\|createWriteStream\|fetch(\|http" <changed files>
```

Classify each: **network**, **filesystem**, **process**, **container**.

## Part 2 — is the control real?

A control is real only if the thing it protects **reads it**. This is the check
that catches the most valuable finding in this codebase's history: a gate that
exists, is correctly implemented, has a clean API — and is called by a
diagnostic command that prints a line.

```bash
grep -rn "<control>" --include=*.ts . | grep -v node_modules
```

Then, separately, **every caller of the function that reads the control**:

```bash
grep -rn "<readerFunction>(" --include=*.ts . | grep -v node_modules
```

If the only caller is a `doctor`-style command, the control is advisory.

## Part 3 — deny by default

The failing mode is a warning that scrolls past. A control that reports a problem
and proceeds is **worse than no control**, because it produces a log line people
learn to ignore.

Check what happens on the failure path:

- does it `throw` / return `deny`, or
- does it `console.warn` and continue?

**And check the noise level.** A control that fires constantly for benign reasons
cannot be read when it fires for a real one. A checksum that trips on every
branch switch will be dismissed as noise on the day it catches a real tamper.

## Part 4 — measure it, do not reason about it

If the boundary is a container or sandbox, **run it**:

```bash
# from inside the boundary, not from the args array
sh -c 'curl --max-time 8 https://example.com'   # expect: no route / BLOCKED
sh -c 'ls /path/outside/the/mount'              # expect: no such file
ls /work                                        # expect: what is actually there
```

**Reading the `dockerArgs` array tells you what was requested, not what
happened.** If the image tag is unpinned, watch for it being pulled mid-test —
that is the proof, not a line of config.

## Report

```
Boundary
  Crossings:     network, filesystem
  Control:       <name> — readers: <N>, callers: <M>
  Reached by:    <the decision point> | NOT REACHED
  Failure mode:  throws/denies | warns and proceeds
  Noise:         fires on <benign condition>? yes/no
  Measured:      <what you ran, and what came back>
  Verdict:       enforced | advisory | absent
```

## Fail conditions

- The decision point does not read the control that governs it
- A failure warns and proceeds
- The control fires on benign conditions often enough to be ignorable
- The boundary was only read in source, never exercised
