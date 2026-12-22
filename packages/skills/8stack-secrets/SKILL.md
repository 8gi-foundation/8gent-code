---
name: 8stack-secrets
description: 8STACK step — what does this inherit from the parent environment, and what does it put on a command line
trigger: /8stack-secrets
tools: [read_file, list_files, search_symbols, run_command]
---

# /8stack-secrets

## Inputs

- **TARGET**: the path, branch, or issue under test
- **CONTEXT**: the layers `/8stack-scope` identified as touched

## Why this step exists

A secret reaches a stranger three ways, and all three are invisible to the test
suite:

1. **Inherited** — the child process gets the whole parent environment
2. **On argv** — passed as `-e KEY=value` or `--token=…`, visible in `ps` and
   `docker ps` to every user on the machine
3. **Bundled** — shipped inside the artefact, or importing a package that is not
   a declared dependency

**Run this before editing, not after.** The point is to know what the new code
will inherit while you are still writing it.

## Part 1 — inheritance

```bash
grep -rn "process\.env\|Bun\.env\|os\.environ" <changed files>
```

Every hit in a **spawn** site is a candidate. A hit that only reads a config flag
is not a leak.

**The question is not "does it read env?" but "what reaches the child?"** A
minimal allow-list beats filtering a full copy: enumerate what the child cannot
start without, and pass only that.

## Part 2 — argv exposure

```bash
grep -rn "spawn\|spawnSync\|Bun\.spawn\|execSync\|execFile" <changed files>
```

Then read how each argument is built. `-e k=v` and `--token=…` are argv by
construction: visible in the process list for the life of the call.

**Do not test this with a real secret.** Putting a live credential on a command
line to prove it is visible is how it becomes visible. Read the args array; that
is the proof.

## Part 3 — bundled artefacts

For anything shipping to other machines:

```bash
cat package.json | grep -A10 '"files"'
```

Then compare against what actually got published:

```bash
ls node_modules/<pkg>/dist/
```

**These disagree, and they will.** A `files` list that omits a build output ships
a package that cannot start; a `--external` on an undeclared dependency ships a
package that cannot load. Both are invisible until someone installs it.

## Report

```
Secrets
  Inherited:  <full env | allow-list of N keys | none>   — evidence: <command>
  On argv:    <N sites | none>                            — evidence: <command>
  Bundled:    <manifest matches artefact | MISMATCH: ...>
  Verdict:    clean | <what leaks and through which path>
```

## Fail conditions

- A spawn site spreads `...process.env` to a child that does not need it
- A secret is passed as a command-line argument
- The published manifest does not match the built artefact

## Note on evidence

If you delete a credential file or regenerate a lockfile as part of this step,
**say so in the report.** A subsequent run will regenerate it and look like the
fix did not hold.
