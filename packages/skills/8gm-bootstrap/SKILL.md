---
name: 8gm-bootstrap
description: 8GM step — capture the context the elephant will carry, before anything is drafted
trigger: /8gm-bootstrap
tools: [read_file, write_file, list_files, search_symbols, run_command]
argument-hint: <target> [prompt]
---

# /8gm-bootstrap

Capture the context the elephant will carry: **what is true, what is proven, and
what is merely claimed.**

## Why this exists

A draft that starts from the issue text inherits the issue's claims. If the
issue says the control is green and it is not, the draft will build on that,
and no later step can tell — because every later step reads the draft.

So the context comes first, and it comes from the tree, not from the prose
around it. The three things that must be separated:

- **true** — the tree says so, and the command is recorded
- **proven** — a check ran, and its verdict names the commit it judged
- **claimed** — someone says so, and no command has been run

Most of what a review would call "wrong" is a claim in the third category
wearing the first's clothes.

## Do

1. **Record the tree.** The commit, the branch, and whether it is dirty:

   ```bash
   git rev-parse HEAD
   git rev-parse --abbrev-ref HEAD
   git status --short
   ```

2. **Record what the controls currently say**, with the commit each verdict
   judged. This is the part the elephant cannot argue with:

   ```bash
   node scripts/control-evidence.mjs --check
   node scripts/check-loop-liveness.mjs
   ```

   A control whose verdict is `fail` is a fact the draft must either work
   around or fix. A control that is `stale` means the verdict describes older
   code than the tree holds, and the draft must not lean on it.

3. **Find the claims.** Read the issue, the spec, the README section, the PR
   description. For each factual claim, ask: what command shows this? If none
   does, it goes in the claims list as a claim.

4. **Run the project's own check for the target**, unmodified, and record the
   real counts:

   ```bash
   bun test <path>          # or whatever the project's check is
   ```

   Record the output. A rounded summary is not a measurement, and a green
   board is not a baseline.

5. **Write the context.** Every line in it is a fact with a source, or a claim
   marked as one. Nothing else goes in.

## Output

Write `.8gm/context.md`:

```
# Context — <target>
Commit:   <sha>
Branch:   <branch>
Tree:     clean | <what is dirty>

## Proven
  - <claim> — <command> → <result> (at <sha>)

## Controls
  <control>  verdict=<pass|fail>  judged <sha>
  ...

## Claims (no command shows these)
  - <claim> — <where it was asserted>

## Baseline
Command:  <exact command>
Result:   <N> pass / <M> fail
Scope:    <what this covers>
NOT covering: <what it cannot see>

Pre-existing failures (not attributable to any change here):
  - <test name>
```

Pass the path to the next step. **Do not draft anything in this step.**
