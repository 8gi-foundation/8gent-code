---
name: 8gm-drift
description: 8GM step — the spec against the tree now: which claims the code has overtaken
trigger: /8gm-drift
tools: [read_file, write_file, list_files, search_symbols, run_command]
argument-hint: <spec path>
---

# /8gm-drift

Compare the spec against the tree **now**: which of its claims the code has
overtaken, and which of its checks no longer say what the spec claims.

## Why this exists

A spec is a claim about a tree, and trees move. The spec is written once and
read for months; the tree is edited daily. Drift is the normal condition, not
the exceptional one.

The failure this prevents is the drift report that is *asserted* rather than
*measured*. "The spec no longer matches the implementation" is a claim, and it
is the same claim the whole model exists to make checkable — a file whose
contents changed while nobody updated the sentence about it.

So: the spec's claims are re-checked against the tree, and the tree's own
verdicts are re-read against the spec. Both directions, both measured.

## Do

1. **Read the spec** (`.8gm/spec.md`). List its claims and its invariants —
   the ones with a cited artefact, and the ones marked as open questions.

2. **Re-read the tree's current state** for each cited artefact. For a claim
   about a file, does the file still say that? For a claim about behaviour,
   does the command still show it?

   ```bash
   git rev-parse HEAD
   git log --oneline <spec-commit>..HEAD -- <path>
   ```

   The second command is the one that matters: it names the commits that moved
   the thing the spec claims about.

3. **Re-read the control verdicts** and compare them to what the spec says
   about the controls:

   ```bash
   node scripts/control-evidence.mjs --check
   node scripts/check-loop-liveness.mjs
   ```

   A spec that says "the boundary is checked by `control: runner boundary`"
   and a recorded verdict of `fail` is drift, and it is drift in the
   *governance* claim — the most consequential kind, because it is the claim
   that makes the rest believable.

4. **Check the open questions.** An open question that has since been answered
   in the tree is drift too: the spec is carrying a question the code has
   already settled.

5. **Separate the drift into two kinds:**

   - **stale** — the tree moved on; the spec should follow
   - **wrong** — the tree moved somewhere the spec should not have followed;
     the spec needs changing, not updating

   A stale claim is caught by re-reading. A wrong claim is caught only by
   noticing that the tree's direction contradicts the spec's intent — and that
   is what the goldfish is for.

6. **Do not fix drift in this step.** Record it. Fixing is a change, and a
   change wants its own baseline.

## Output

Write `.8gm/drift.md`:

```
# Drift — <spec path>
Spec commit:  <sha>
Tree commit:  <sha>
Verdicts at:  <sha>

## Stale — the tree moved on
  - <claim> — <artefact> changed by <commit> (<sha>)

## Wrong — the tree moved the wrong way
  - <claim> — <what the tree now does, and why it contradicts the spec>

## Governance drift
  - <spec claim about a control> — recorded verdict is <verdict> at <sha>

## Open questions the tree has since answered
  - <question> — answered by <commit>

## Clean
  - <claims that still hold, with the command that shows it>
```

**Do not modify the spec in this step.**
