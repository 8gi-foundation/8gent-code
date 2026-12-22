---
name: 8si-measure
description: 8SI step 5 — the number after, from the same command on the same tree shape, or it is not a delta
trigger: /8si-measure
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8si-measure

## Inputs

- `.8si/<slug>/baseline.md` — `Command`, `Scope digest`, `Before`, `Noise`,
  `Direction`, `Commit`.
- `.8si/<slug>/experiment.md` — `Commit` and `Revert`.
- **SLUG** — the same slug.

**Refusal.** Both files must exist. The baseline must carry a numeric `Before`
and a `Scope digest`; the experiment must carry a `Commit`. A measurement taken
without those is a number looking for a comparison, and it will find one.

```bash
D=".8si/$SLUG"; B="$D/baseline.md"; E="$D/experiment.md"
[ -s "$B" ] || { echo "8si-measure: baseline.md missing — run /8si-baseline first"; exit 1; }
[ -s "$E" ] || { echo "8si-measure: experiment.md missing — run /8si-experiment first"; exit 1; }
grep -qE '^Before:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$B" || { echo "8si-measure: no numeric Before"; exit 1; }
grep -qE '^Noise:[[:space:]]*-?[0-9]+(\.[0-9]+)?$'  "$B" || { echo "8si-measure: no numeric Noise"; exit 1; }
grep -qE '^Scope digest:[[:space:]]*[0-9a-f]{8,}' "$B" || { echo "8si-measure: no scope digest"; exit 1; }
grep -qE '^Commit:[[:space:]]*[0-9a-f]{7,}' "$E"    || { echo "8si-measure: experiment has no Commit"; exit 1; }
```

## What this step must produce

`.8si/<slug>/measure.md`, in which every comparability field is copied from the
baseline rather than retyped, and the one new number is the result.

```
# Measure — <slug>

Baseline:        .8si/<slug>/baseline.md
Experiment:      .8si/<slug>/experiment.md
Command:         <byte-identical to baseline Command>
Extract:         <byte-identical to baseline Extract>
Scope digest:    <byte-identical to baseline Scope digest>
Commit:          <experiment sha>
Tree:            clean outside .8si
Run 1:           <number>
Run 2:           <number>
After:           <the conservative run>
Delta:           <Before - After, or After - Before for higher-is-better>
Change:          <Delta as a percentage of Before>
Noise:           <baseline Noise>
Output line:     <the verbatim stdout line>
Comparable:      yes
```

## The failure this prevents

**Two measurements that are not comparable, presented as a delta.**

Three versions of it are committed in this repository.

**A different file set.** `benchmarks/results.tsv` carries 1822 lines: one
header, **18** human annotations beginning with `//`, and **1803** rows whose
score column parses as a number.

```bash
awk -F'\t' 'NR>1 && $3 ~ /^[0-9.]+$/ {n++} END{print n}' benchmarks/results.tsv   # 1803
awk 'END{print NR-1}' benchmarks/results.tsv                                      # 1821
```

`benchmarks/gate.ts:113` computes `Number.isNaN(score)` and drops the annotation
rows, so the gate averages 1803. An ad-hoc `awk -F'\t' '{s+=$3} END{print s/NR}'`
over the same bytes averages 1822 cells. Both are "the benchmark score". They are
not the same number, and the difference is a parse, not a result.

**A different meaning.** `scripts/benchmark.ts:106` computes `speedup: astTime /
tradTime`; `packages/memory/bench/vec-search.ts:151` computes `speedup: jsMs /
vecMs`. In the first, 198 means 198 times slower. In the second, 198 means 198
times faster. Presenting one beside the other is a delta between two units that
happen to share a name.

**A different tree.** `benchmark-results.json` holds runs from 2026-03-10, was
last committed 2026-11-01, and HEAD is 2026-11-09. Subtracting today's run from
that file subtracts an eight-month-old tree from today's, and calls the result
progress.

This step refuses all three, because it does not compare numbers. It compares the
things that produced them: the command string, the scope digest, and the commit
graph. A number is only allowed to enter the delta if those three agree with the
baseline.

## Do

### 1. Copy the command, do not retype it

```bash
CMD=$(sed -n 's/^Command:[[:space:]]*//p' "$B")
```

Byte-identical. `bun test` and `bun run test` are different measurements, and so
are `bun test packages/` and `bun test .` — same runner, different set.

### 2. Recompute the scope digest

```bash
SCOPE_CMD=$(sed -n 's/^Scope:[[:space:]]*//p' "$B")
NOW=$(eval "$SCOPE_CMD" | LC_ALL=C sort | sha256sum | cut -d' ' -f1)
WAS=$(sed -n 's/^Scope digest:[[:space:]]*//p' "$B" | tr -d '[:space:]')
[ "$NOW" = "$WAS" ] || { echo "8si-measure: scope moved: $WAS -> $NOW"; exit 1; }
```

If the digest differs, the change added or removed a file the metric command
reads. That is a different population, and comparing before to after is comparing
a sample of eight files with a sample of nine.

### 3. Prove the tree is the experiment, and nothing else

```bash
EXP=$(sed -n 's/^Commit:[[:space:]]*//p' "$E" | tr -d '[:space:]')
BASE=$(sed -n 's/^Commit:[[:space:]]*//p' "$B" | tr -d '[:space:]')

[ "$(git rev-parse "$EXP^")" = "$BASE" ] || { echo "8si-measure: experiment is not a child of the baseline commit"; exit 1; }
git merge-base --is-ancestor "$EXP" HEAD || { echo "8si-measure: experiment commit is not in this history"; exit 1; }
git diff --name-only "$EXP"..HEAD | grep -vq '^\.8si/' && { echo "8si-measure: tree differs from the experiment outside .8si"; exit 1; }
git status --porcelain -- . ':!.8si' | grep -q . && { echo "8si-measure: uncommitted changes outside .8si"; exit 1; }
```

Committed artefacts under `.8si/` are allowed; they are the record, not the
system. Anything else is a second change, and a second change makes the delta
unattributable.

### 4. Run it twice, extract the same way

Same extraction as the baseline: the `Extract` string, unchanged, applied to the
same line. If the baseline read `p95=312ms`, this run reads `p95=...ms` — not the
mean, not the min, not the total.

```bash
RUNLOG1=$(mktemp); RUNLOG2=$(mktemp)
RUN1=$(eval "$CMD" 2>&1 | tee "$RUNLOG1" | <extraction>)
RUN2=$(eval "$CMD" 2>&1 | tee "$RUNLOG2" | <extraction>)
```

### 5. Take the conservative run

The same rule as the baseline: the lower of the two when lower is better, the
higher when higher is better. A delta computed from the friendly run is a delta
in the shape of an advertisement.

### 6. Compute the delta

```bash
DIR=$(sed -n 's/^Direction:[[:space:]]*//p' "$B" | tr -d '[:space:]')
BEFORE=$(sed -n 's/^Before:[[:space:]]*//p' "$B")
DELTA=$(awk -v b="$BEFORE" -v a="$AFTER" -v d="$DIR" 'BEGIN{ printf "%.4f", (d=="lower") ? b-a : a-b }')
CHANGE=$(awk -v b="$BEFORE" -v dt="$DELTA" 'BEGIN{ printf "%.2f", (b==0) ? 0 : dt*100/b }')
```

`Delta` is **improvement**: positive means the metric moved the way `Direction`
says is better. A negative delta is a regression and the sign is not optional.

## Sufficiency check

```bash
M="$D/measure.md"
BASE_CMD=$(sed -n 's/^Command:[[:space:]]*//p' "$B")
MEAS_CMD=$(sed -n 's/^Command:[[:space:]]*//p' "$M")
[ "$BASE_CMD" = "$MEAS_CMD" ] || { echo "8si-measure: Command differs from baseline"; exit 1; }

BASE_EX=$(sed -n 's/^Extract:[[:space:]]*//p' "$B")
MEAS_EX=$(sed -n 's/^Extract:[[:space:]]*//p' "$M")
[ -n "$BASE_EX" ] || { echo "8si-measure: baseline has no Extract rule"; exit 1; }
[ "$BASE_EX" = "$MEAS_EX" ] || { echo "8si-measure: Extract differs from baseline"; exit 1; }

BASE_DIG=$(sed -n 's/^Scope digest:[[:space:]]*//p' "$B" | tr -d '[:space:]')
MEAS_DIG=$(sed -n 's/^Scope digest:[[:space:]]*//p' "$M" | tr -d '[:space:]')
[ "$BASE_DIG" = "$MEAS_DIG" ] || { echo "8si-measure: Scope digest differs from baseline"; exit 1; }

R1=$(sed -n 's/^Run 1:[[:space:]]*//p' "$M" | tr -d '[:space:]')
R2=$(sed -n 's/^Run 2:[[:space:]]*//p' "$M" | tr -d '[:space:]')
BEFORE=$(sed -n 's/^Before:[[:space:]]*//p' "$B" | tr -d '[:space:]')
AFTER=$(sed -n 's/^After:[[:space:]]*//p' "$M" | tr -d '[:space:]')
DELTA=$(sed -n 's/^Delta:[[:space:]]*//p' "$M" | tr -d '[:space:]')
DIR=$(sed -n 's/^Direction:[[:space:]]*//p' "$B" | tr -d '[:space:]')

grep -qE '^After:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$M" || { echo "8si-measure: After is not a number"; exit 1; }
grep -qE '^Delta:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$M" || { echo "8si-measure: Delta is not a number"; exit 1; }
grep -qE '^Comparable:[[:space:]]*yes[[:space:]]*$' "$M" || { echo "8si-measure: Comparable is not yes"; exit 1; }

awk -v r1="$R1" -v r2="$R2" -v a="$AFTER" -v d="$DIR" 'BEGIN{
  want = (d=="lower") ? ((r1<r2)?r1:r2) : ((r1>r2)?r1:r2);
  if (a+0 != want+0) { printf "After %s is not the conservative run %s\n", a, want; exit 1 }
}' || exit 1

WANT=$(awk -v b="$BEFORE" -v a="$AFTER" -v d="$DIR" 'BEGIN{ printf "%.4f", (d=="lower") ? b-a : a-b }')
awk -v got="$DELTA" -v want="$WANT" 'BEGIN{ if (got-want > 0.0002 || want-got > 0.0002) { printf "Delta %s does not equal %s\n", got, want; exit 1 } }' || exit 1
```

## Fail conditions

- **`Command` differs from the baseline by one character** — different
  measurement. Re-baseline with the new command; do not subtract.
- **`Scope digest` differs** — a file was added or removed from what the command
  reads. That is a new population.
- **HEAD has moved past the experiment commit with code changes** — the tree is
  no longer the experiment. Measure at the commit, or revert the extra work.
- **`After` is not the conservative run** — the delta is inflated by selection.
- **The command printed a different shape of output than the baseline** — the
  number was then extracted by a different rule. That is the 1803-versus-1821
  read of `results.tsv`, in a different file.
- **`Comparable` is anything other than `yes`** — the run produced a number that
  cannot enter the decision. Write the reason in the field and stop; step 6 will
  refuse on it.
