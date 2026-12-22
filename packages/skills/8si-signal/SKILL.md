---
name: 8si-signal
description: 8SI step 2 — rank candidate improvements by measured headroom weighted by share, not by which one is loudest
trigger: /8si-signal
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8si-signal

## Inputs

- `.8si/<slug>/baseline.md` — the metric, its direction, its unit, and `Before`.
- **SLUG** — the same slug.
- The commands that decompose the metric into terms.

**Refusal.** The baseline must exist, be non-empty, and contain a numeric
`Before`. A baseline with a title and a command but no number is a bookmark, not
a measurement, and every candidate ranked against it is fiction.

```bash
D=".8si/$SLUG"; B="$D/baseline.md"
[ -s "$B" ] || { echo "8si-signal: baseline.md missing or empty — run /8si-baseline first"; exit 1; }
grep -qE '^Before:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$B" || {
  echo "8si-signal: baseline has no numeric Before — nothing to rank against"; exit 1; }
grep -qE '^Command:[[:space:]]*[^[:space:]]' "$B" || { echo "8si-signal: baseline has no Command"; exit 1; }
```

## What this step must produce

`.8si/<slug>/signal.md`: the metric decomposed into terms, each with a measured
current value, a measured ceiling, the headroom between them, and the share of
the total the term accounts for. Ranked by the product of the last two.

```
# Signal — <slug>

Baseline:      .8si/<slug>/baseline.md
Metric:        <same name as baseline>
Unit:          <same unit>
Total:         <number>   <- what the terms sum to, from Total command
Total command: <exact command that printed Total>

| # | Candidate | Term | Current | Ceiling | Headroom | Share | Weighted | Evidence | Moves |
|---|-----------|------|---------|---------|----------|-------|----------|----------|-------|
| 1 |           |      |         |         |          |       |          | `<cmd>` -> `<line>` | |

Chosen:       #<n> — <candidate>
Why:          <one line: largest weighted headroom, and what it is a share of>
Rejected:     #<n> — <the loud candidate that lost, and to what>
```

The columns are arithmetic, not prose:

- **Current** — this term's contribution to the metric, as measured now.
- **Ceiling** — the best value this term has ever been observed at, or its
  theoretical floor, printed by a command. Not a guess and not an aspiration.
- **Headroom** — `|Ceiling - Current|`.
- **Share** — `Current / Total * 100`, the percentage of the system this term is.
- **Weighted** — `Headroom * Share / 100`, the system-level gain if this term hit
  its ceiling while everything else held still.
- **Evidence** — the command and the exact output line behind `Current`.

## The failure this prevents

**Optimising the loudest symptom rather than the largest term.**

`benchmark-results.json` is the committed record of exactly this mistake. Its
headline is the loud number: ast-first parsing saves 2199 → 1183 tokens, 46.2%.
Ranking candidates by tokens saved puts that change first, and the change is real
— the count is in the file.

The term it sits in is not the term that matters. The same rows record 0.0799s
against 15.86s:

```bash
node -e 'const r=require("./benchmark-results.json").results[0];
console.log(r.name, "tokens", r.traditional.tokens, "->", r.astFirst.tokens);
console.log(r.name, "time  ", r.traditional.time.toFixed(4), "->", r.astFirst.time.toFixed(4),
  "ratio", (r.astFirst.time/r.traditional.time).toFixed(1))'
# scripts/benchmark.ts tokens 2199 -> 1183
# scripts/benchmark.ts time   0.0799 -> 15.8600 ratio 198.5
```

Token count is a large share of nothing a user waits on. Wall-clock is the
metric, and in the wall-clock decomposition this candidate has **negative**
headroom — its "ceiling" is the value it came from. A ranking by headroom
weighted by share puts it last, with a negative number, which is where it belongs.

The same record calls that ratio `"speedup": 198.4578`, because
`scripts/benchmark.ts:106` computes `speedup: astTime / tradTime`, while
`packages/memory/bench/vec-search.ts:151` computes `speedup = jsMs / vecMs`. Above
1 is slower in the first harness and faster in the second. A candidate ranked by a
number whose direction is not stated is not ranked; it is sorted by vocabulary.

## Do

### 1. Decompose the metric

Split the baseline metric into the terms that sum to it, using a command, not a
reading of the code. For a harness: per-file or per-stage timings. For a build:
per-package durations. For a suite: per-suite runtimes. If the terms do not sum
to `Total`, the decomposition is wrong and the ranking is noise.

```bash
# the terms, and the total they must add up to
TERMS=$(mktemp)
bun --config=bin/bunfig.empty.toml run benchmarks/runner.ts 2>&1 | tee "$TERMS"
```

### 2. Measure each term's current value

Run the command; paste the line. A term measured by a different command than the
one in `baseline.md`'s `Command` is a different metric, and comparing it to
`Before` is the failure step 5 exists to catch.

### 3. Measure each ceiling

The ceiling comes from evidence, in this order:

1. the best value this term has produced on this machine, with the command and
   commit that produced it;
2. the theoretical floor, computed — `n` items at `c` cost each;
3. a recorded figure from a run you can cite.

There is no fourth source. A ceiling pulled from memory produces a headroom that
cannot be violated by any experiment, which makes the ranking unfalsifiable and
the chosen candidate untestable.

### 4. Compute, do not estimate

```bash
TOTAL=$(sed -n 's/^Total:[[:space:]]*//p' "$D/signal.md" | tr -d '[:space:]')
awk -F'|' -v total="$TOTAL" '/^\| [0-9]+ /{
  for (i=1;i<=NF;i++) gsub(/^[ \t]+|[ \t]+$/,"",$i);
  cur=$5+0; ceil=$6+0;
  h = (ceil > cur) ? ceil - cur : cur - ceil;
  share = total > 0 ? cur * 100 / total : 0;
  w = h * share / 100;
  printf "%s\t%s\t%.4f\t%.2f\t%.4f\n", $2, $4, h, share, w;
}' "$D/signal.md"
```

### 5. Rank, and record what lost

Sort by `Weighted`, descending. Then write `Rejected:` naming the candidate that
looks most urgent and did not win, with the number that disqualified it. The
rejected line is the record that the loud option was considered and measured, not
ignored.

### 6. Refuse a tie

Two candidates within 5% of each other on `Weighted` are one candidate until one
of them is measured more precisely. Say which extra measurement would separate
them, and pick the one with the smaller `Current` — the term that is already
cheap has less room to be lying about its cost.

## Sufficiency check

```bash
S="$D/signal.md"
rows=$(grep -cE '^\| [0-9]+ ' "$S")
[ "$rows" -ge 2 ] || { echo "8si-signal: need at least two candidates, got $rows"; exit 1; }

TOTAL=$(sed -n 's/^Total:[[:space:]]*//p' "$S" | tr -d '[:space:]')
awk -F'|' -v total="$TOTAL" '
  /^\| [0-9]+ /{
    for (i=1;i<=NF;i++) gsub(/^[ \t]+|[ \t]+$/,"",$i);
    cur=$5+0; ceil=$6+0; h=$7+0; sh=$8+0; w=$9+0;
    want = (ceil > cur) ? ceil - cur : cur - ceil;
    if (h - want > 0.005 || want - h > 0.005) { print "headroom wrong at row " $2 ": " h " vs " want; bad=1 }
    if (sh < 0 || total > 0 && sh > 100.001) { print "share out of range at row " $2; bad=1 }
    if (seen && w > prev + 0.0001) { print "rows are not sorted by weighted headroom at row " $2; bad=1 }
    prev = w; seen = 1;
  }
  END { exit bad }' "$S" || exit 1

# the loop metric must appear in the ranking, or this ranks a different system
grep -qF "$(sed -n 's/^Metric:[[:space:]]*//p' "$B" | sed 's/[[:space:]]*$//')" "$S" || {
  echo "8si-signal: no row moves the baseline metric"; exit 1; }
```

## Fail conditions

- **One candidate** — there was nothing to choose between, so the ranking did no
  work. Either decompose further or the answer was already known.
- **`Ceiling` equals `Current` on every row** — headroom is zero everywhere, and
  the ceiling was assumed rather than measured.
- **`Total` does not equal the sum of `Current`** — the decomposition misses a
  term, and the missing term is usually the one that would have won.
- **A candidate's `Evidence` is a file or a comment, not a command** — it is a
  claim, and claims rank last by default.
- **The chosen candidate is the one with the largest `Current`** — that is the
  largest term, not the largest headroom. State the difference or re-rank.
