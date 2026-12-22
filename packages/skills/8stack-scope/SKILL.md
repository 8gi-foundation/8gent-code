---
name: 8stack-scope
description: 8STACK step — which files and which stack layers does this change touch
trigger: /8stack-scope
tools: [read_file, list_files, search_symbols, run_command]
---

# /8stack-scope

## Inputs

- **TARGET**: the path, branch, or issue under test
- **CONTEXT**: everything upstream steps established (none — this is step 1)

## What this step must produce

### 1. The change, in files

```bash
git diff --name-only <base>..<target>
git diff --stat <base>..<target>
```

**Take the baseline from the branch's own merge-base, not from `main`.** A branch
on a divergent lineage reports ~1880 changed files when its real work is two.
Measure from the merge-base or you will file a 343-line diff that is actually
223 lines, or the reverse.

```bash
MB=$(git merge-base origin/main "$TARGET")
git diff --name-only "$MB".."$TARGET"
git rev-list --count "$MB".."$TARGET"
```

**No merge-base at all is itself a finding.** Report it and stop — that branch is
not reviewable, and no amount of testing changes that.

### 2. The layers it touches

Map every changed file to one of the six layers. Most changes touch two.

| Layer | Files that signal it |
|---|---|
| **secrets** | anything reading `process.env`, `Bun.env`, `os.environ`, spawning a child |
| **boundary** | `spawn`, `spawnSync`, `Bun.spawn`, `exec`, docker, network calls, file IPC |
| **runtime** | `bin/`, `apps/`, entry points, anything that must *run* |
| **interface** | `apps/tui`, `apps/web`, anything a person looks at |
| **data** | migrations, schema, stores |
| **build** | `package.json`, lockfiles, bundler config, CI |

### 3. What is NOT touched

State it explicitly. The layers you skip are the ones you are asserting are safe,
and an unstated assumption reads as a verified result.

### 4. Test coverage of the change

```bash
git diff --name-only "$MB".."$TARGET" | grep -E "\.test\.|\.spec\."
```

If the change has no test touching the same directory, say so now. It will not
improve by the end of the run.

## Report

```
Scope
  Change:    <N> commit(s), <M> file(s), from base <sha>
  Layers:    secrets, boundary, runtime
  Untouched: interface, data, build   (stated, not assumed)
  Tests:     0 new test files touch this change
```

## Fail conditions

- **No merge-base with the base branch** — the lineage is unrelated. Stop and report.
- **Change is larger than the task** — you are about to review something you did
  not write. Narrow the target first.
- **Layers cannot be determined** — you have not read the files yet. Read them.
