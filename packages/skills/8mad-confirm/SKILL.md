---
name: 8mad-confirm
description: 8mad step 7 — the gate: every requirement maps to a slice and to a check that runs
trigger: /8mad-confirm
tools: [read_file, write_file, search_symbols, run_command]
---

# /8mad-confirm

## Inputs

- All six artefacts: `scope.md`, `project-brief.md`, `prd.md`, `architecture.md`,
  `epics.md`, `edge-case-catalog.md`.
- The repository, so that every command named by a slice can be resolved to a file
  that exists.

**Refusal.** The gate cannot pass on partial input, and it does not attempt to
infer the missing piece:

```bash
for f in scope.md project-brief.md prd.md architecture.md epics.md edge-case-catalog.md; do
  [ -s "docs/8mad/$SLUG/$f" ] || {
    echo "8mad-confirm: $f missing or empty — the gate needs all six"; exit 1; }
done
```

## What this step must produce

`docs/8mad/<slug>/confirm.md`, containing:

1. **Seven checks, each with its command, its result, and its count.** A check
   without a command is not a check.
2. **A verdict: `PASS` or `FAIL`.** There is no third state.
3. **The falsification record** — the gate run against a deliberately broken copy,
   showing it reported the break.
4. **An `Unproven` list, mandatory and non-empty in substance.** If nothing is
   unproven, write "none" after checking, not before.

## The failure this prevents

**A plan whose last step is optimism.**

The recorded `epics.md` closes with ten checkboxes:

- `[ ] All TypeScript, no any types`
- `[ ] Anonymous mode fully functional (no regressions)`
- `[ ] Offline mode degrades gracefully (no crashes)`
- `[ ] All code follows existing package patterns`

Each is a state of the world, not a command. No line says who runs what to tick
one, so they are ticked in the last hour of the last day, by the person who wants
the phase to be over.

The same shape appears in `sprint-brief.md`, where `- [ ] bun:test covering all
stop condition paths` sits beside "Estimated: 3-4 hour focused sprint per gate".
An estimate is standing where a check belongs. That is what optimism looks like in
a plan file: a checkbox with no command behind it, and a duration in place of a
result.

The gate replaces the checkbox with a trace: every criterion reaches a
requirement, every requirement reaches a slice, every slice reaches a command, and
that command exists on disk. What remains after the trace is printed as unproven —
which is the only honest way to end a plan.

## Do

### G1 — Every brief criterion reaches a requirement

```bash
b="docs/8mad/$SLUG/project-brief.md"; p="docs/8mad/$SLUG/prd.md"
for c in $(grep -oE '^\| C[0-9]+' "$b" | awk '{print $2}'); do
  grep -qE "\| $c \|" "$p" || echo "FAIL G1 untraced criterion: $c"
done
```

### G2 — Every requirement reaches a slice

```bash
e="docs/8mad/$SLUG/epics.md"
for r in $(grep -oE '^\| R[0-9]+' "$p" | awk '{print $2}'); do
  grep -qE "\b$r\b" "$e" || echo "FAIL G2 requirement with no slice: $r"
done
```

### G3 — Every slice names a command, and the command exists

```bash
slices=$(grep -cE '^### S[0-9]+\.[0-9]+' "$e")
named=$(grep -cE '^\- \*\*Verifies with:\*\* [^ ]' "$e")
echo "G3 slices=$slices named=$named"
grep -oE '`/[0-9a-z-]+' "$e" | tr -d '`' | sort -u | while read -r c; do
  test -f "$HOME/.claude/commands/${c#/}.md" || echo "FAIL G3 missing command: $c"
done
```

A cited `/8dw-…` or `/8stack-…` that does not exist is a verification that cannot
be run, which is the same as no verification — except that it reads as one.

### G4 — Every requirement has an edge case, and every edge case has a detection

```bash
k="docs/8mad/$SLUG/edge-case-catalog.md"
for r in $(grep -oE '^\| R[0-9]+' "$p" | awk '{print $2}'); do
  grep -qE "\b$r\b" "$k" || echo "FAIL G4 requirement with no edge case: $r"
done
awk '/^\*\*Severity:\*\*/{s=$0} /^\*\*Detection:\*\*/{if ($0 ~ /None currently/) print "G4 wart: no detection near " s}' "$k"
for s in $(grep -oE '^### S[0-9]+\.[0-9]+' "$e" | awk '{print $2}'); do
  grep -q "^\*\*Surface:\*\* $s" "$k" || echo "FAIL G4 slice with no catalogue entry: $s"
done
```

An entry whose detection is `None currently` is not an automatic `FAIL` — it is a
wart, printed and carried into `Unproven`. The distinction matters: the recorded
catalog is useful precisely because it admits half its detections do not exist.

### G5 — Every decision has alternatives and a reversal condition

```bash
a="docs/8mad/$SLUG/architecture.md"
d=$(grep -cE '^### D[0-9]+' "$a")
rev=$(grep -c 'What would reverse it' "$a")
echo "G5 decisions=$d reversals=$rev"
test "$d" -eq "$rev" || echo "FAIL G5 a decision has no reversal condition"
awk '/\*\*Alternatives:\*\*/ && gsub(/\([a-z]\)/, "&") < 2 { print "FAIL G5 fewer than two alternatives: " $0 }' "$a"
```

### G6 — No unfinished markers, no stub sections

The bracket in the character class is not style: it keeps the pattern out of this
file while still matching it in the artefacts.

```bash
grep -nE "\b(T[O]DO|T[B]D|F[I]XME|X[X]X)\b" docs/8mad/$SLUG/*.md && echo "FAIL G6 marker found"
awk 'function flush(){ if(h!="" && n<2) print "G6 wart: thin section: " h }
     /^## /{flush(); h=$0; n=0; next}
     { if(length($0)>0) n++ }
     END{flush()}' "$p" "$a" "$e" "$k"
```

A section with fewer than two non-blank lines is a heading promising content. That
is a stub, and it is worse than an absent section because a reader counts it.

### G7 — No contradictions across artefacts

Three comparisons, all mechanical:

```bash
# one quantity, one number
grep -ohE "< ?[0-9]+ ?(s|ms|%|MB|GB)" "$b" | sort | uniq -c
grep -ohE "< ?[0-9]+ ?(s|ms|%|MB|GB)" "$p" | sort | uniq -c

# every exclusion's name, counted where it must not silently appear
for x in $(grep -oE '^\| X[0-9]+ \| [^|]+' "docs/8mad/$SLUG/scope.md" | cut -d'|' -f3 | tr -d ' '); do
  printf '%s: ' "$x"; grep -c "$x" "$a"
done
```

The first pair is how the recorded plan's `3s` and `30s` for the same auth flow
become visible as a contradiction rather than a formatting difference. The second
is a heuristic, not a verdict: a name from the exclusion table appearing in the
architecture may be the architecture excluding it too. Report the hits with their
lines and read them. A hit with no exclusion sentence beside it is a violation.

### Falsify the gate

A gate that has only ever returned `PASS` is a checklist with a command wrapper.
Before issuing a verdict, break a copy and prove the gate notices:

```bash
tmp=$(mktemp -d); cp -r "docs/8mad/$SLUG" "$tmp/plan"
sed -i '/^| R1 /d' "$tmp/plan/prd.md"
# re-run G2 with p="$tmp/plan/prd.md" and e="$tmp/plan/epics.md" — it must print
# "FAIL G2 requirement with no slice: R1"
```

If the gate stays silent, the trace is not reading what you think it is reading.
Fix the gate before issuing any verdict.

### The gate is not editable

The gate does not fix the plan. A missing trace is repaired by reopening the step
that dropped the link — usually `epics.md` — and re-running forward from there.
Three things are forbidden because each converts a finding into a decoration:

- Editing an earlier artefact so the gate passes.
- Adding a slice whose only content is a requirement reference.
- Recording `PASS` with a comment explaining why one check does not apply.

## Output

```markdown
# <Slug> — Plan Gate

**Date:** <date>
**Checks:** G1–G7

| Check | What it proves | Result | Count |
|---|---|---|---|
| G1 | every criterion reaches a requirement | PASS | <n>/<n> |
| G2 | every requirement reaches a slice | PASS | <n>/<n> |
| G3 | every slice names a command that exists | PASS | <n>/<n> |
| G4 | every requirement has an edge case | PASS | <n>/<n>, <n> warts |
| G5 | every decision has alternatives and a reversal | PASS | <n>/<n> |
| G6 | no unfinished markers, no stub sections | PASS | <n> found |
| G7 | no contradictions across artefacts | PASS | <n> found |

## Falsification

Gate re-run against a copy with `R1` removed: reported
`FAIL G2 requirement with no slice: R1`. The gate can fail.

## Unproven

- <what the gate cannot check, and why>

## Verdict

PASS
```

`FAIL` is a legitimate and common verdict. It means the plan is not ready, which
is information, and the run goes back to the step that broke the trace.

## Fail conditions

- **Any G check reports a failure** — the verdict is `FAIL`. There is no partial
  pass and no "passes except".
- **The falsification step did not produce the expected failure** — the gate is
  broken; no verdict may be issued until it is fixed.
- **`Unproven` is empty without an explanation** — either nothing was checked, or
  the gate is not looking at the hard parts. Both read the same in a file.
- **A section exists to hold a single sentence** — it is a stub, and it will be
  counted as coverage.
- **The verdict is `PASS` and the definition of done is still a checkbox list** —
  the plan has a gate and no completion condition. Send it back to step 5.
