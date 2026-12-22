---
name: 8stack-interface
description: 8STACK step — what does a person actually see, and does it match what the code claims
trigger: /8stack-interface
tools: [read_file, list_files, search_symbols, run_command]
---

# /8stack-interface

## Inputs

- **TARGET**: the path, branch, or issue under test
- **CONTEXT**: layers and files from `/8stack-scope`

## Why this is a layer and not a footnote

A change can be correct in every measurable respect and still be wrong to the
person using it. The failure modes are specific and invisible to unit tests:

- the UI loads and renders **garbage** — the test asserts it mounted
- a warning prints on every run and nobody reads it
- the header shows the package folder, not the one you launched from
- a count, path, or version in the interface is stale and nothing checks it

## Part 1 — render it

For a TUI or CLI, **run it and read the output**, not just the exit code:

```bash
bun run tui 2>&1 | head -40
```

For a web surface, drive a real browser tab and look. Do not assert on the DOM
alone — the question is what a person sees.

## Part 2 — read every string the user sees

Strings are assertions nobody made. Pull the user-facing text and check it:

```bash
grep -rnE "\"[A-Z][a-z]+ .*\"|'[A-Z][a-z]+ .*'" <ui files> | head -30
```

Look specifically for:

- **paths** — does it show where you launched from, or the package folder?
- **versions** — does it match what is actually installed?
- **counts** — providers `0/3` when three are configured is a bug, not a state
- **provider names** — does it name models that are actually served? An API that
  silently aliases an unserved model id will happily display it.

## Part 3 — warnings are output

**A warning the user sees is part of the interface.** If the change causes a
line to print on every run, that is a UX change, and it will train people to
ignore output. Record it:

```bash
<command> 2>&1 | grep -i "warn\|deprecat\|mismatch" 
```

If it fires on every invocation for a benign reason, it is noise, and it will
be invisible the day it matters.

## Part 4 — cross-check against the code's own claims

The interface and the implementation are allowed to disagree. When they do:

- **the code is right, the display is stale** — fix the display
- **the display is right, the code is wrong** — fix the code

**Say which.** "The UI says 3 providers and 2 are configured" is a finding;
"something is inconsistent" is not.

## Report

```
Interface
  Rendered:  <command> -> <what appeared>
  Strings:   <N user-facing, checked>
  Mismatches: <path | version | count | provider-name> — code vs display
  New noise:  <warnings now printed on every run, or none>
  Verdict:    correct | <what a user would see wrong>
```

## Fail conditions

- Reported "it loads" without saying what it displayed
- A user-facing count, path, or version was not cross-checked against reality
- A new per-run warning was introduced and not recorded
