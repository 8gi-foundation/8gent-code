---
name: 8si-baseline
description: 8SI step 1 — the number before, from a named command, with the file set it actually read recorded as a digest
trigger: /8si-baseline
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8si-baseline

## Inputs

- **SLUG** — names `.8si/<slug>/`.
- **QUESTION** — the suspicion from the orchestrator, e.g. "the harness is slow".
- **Repository at HEAD** — clean, or with the dirt listed in the record.

**Refusal.** This step has no predecessor artefact, so it refuses from the other
side: it will not overwrite a baseline unless the run was declared a revision,
and it will not write a baseline that contains no number.

```bash
D=".8si/$SLUG"
if [ -s "$D/baseline.md" ] && [ "${REVISION:-0}" != "1" ]; then
  echo "8si-baseline: baseline.md already exists — pass REVISION=1 to re-baseline"; exit 1
fi
mkdir -p "$D"
```

## What this step must produce

`.8si/<slug>/baseline.md`, with every field below filled. The field names are
parsed by steps 2 to 6, so they are literal.

```
# Baseline — <slug>

Slug:           <slug>
Metric:         <name>
Direction:      lower | higher
Command:        <exact command, one line, no shell history>
Extract:        <command that turns Command's stdout into the one number>
Scope:          <exact command that prints the files Command reads>
Scope digest:   <sha256 of that output>
Commit:         <git rev-parse HEAD>
Tree:           clean | dirty: <paths>
Run 1:          <number>
Run 2:          <number>
Before:         <the conservative run>
Noise:          <|Run 2 - Run 1|>
Unit:           <ms | tokens | bytes | assertions | ...>
Output line:    <the verbatim stdout line the number was read from>
Not measured:   <what this command cannot see>
```

`Before` is the run **less favourable to the change you are about to make**: the
lower of the two when lower is better, the higher when higher is better. Picking
the friendlier of two runs inflates every delta that follows, and nothing
downstream can detect it.

## The failure this prevents

**A baseline taken from a different tree, or a different file set, than the
change will be measured on.**

`package.json` defines `"typecheck": "tsc --noEmit"`, and `tsconfig.json` includes
`apps/**/*` and `packages/**/*` only. The include set is 2518 tracked files; none
of the 136 under `benchmarks/` and `scripts/benchmark.ts` are in it:

```bash
git ls-files 'apps/**/*.ts' 'apps/**/*.tsx' 'packages/**/*.ts' 'packages/**/*.tsx' | wc -l   # 2518
git ls-files 'benchmarks/**/*.ts' 'scripts/benchmark.ts' | wc -l                             # 136
```

A change under `benchmarks/` measured with that command reports the same number
before and after — because it read a set of files the change cannot affect. The
number is real; the comparison is meaningless. This is the `typecheck` incident,
and it is reproducible in this tree today.

The same shape appears in committed data: `benchmark-results.json` records
measurements taken on 2026-03-10, the file was last committed 2026-11-01, and
HEAD is 2026-11-09. Anyone quoting the 46.2% saving from it is quoting a tree
eight months older than the code they are about to change.

```bash
git log -1 --format='baseline file: %ad' --date=short -- benchmark-results.json
git log -1 --format='HEAD:          %ad' --date=short
```

## Do

### 1. Name the metric and its direction

One metric. A name, a unit, and the direction that counts as better. "Latency",
`lower`, ms. "Covered assertions", `higher`, count. A metric with no direction
cannot produce a decision, only a table.

### 2. Name the command that produces it

The exact string you will run again in step 5. It must print the number to
stdout, and it must do so without a human reading a graph. If it prints a table,
the delta is read from a named column and that column is stated in `Output line`.

`Extract` is the pipeline from that stdout to the single number, and it is
recorded because the measurement is the pair, not the command. `grep -oE
'p95=[0-9]+' | cut -d= -f2` on one line and `sed -n '2p' | awk '{print $3}'` on
another can read the same output and produce different numbers. Step 5 reuses
this exact string.

### 3. Name the scope, and digest it

`Scope` is a command that prints the files `Command` reads. It is the defence
against measuring a different set of files at the other end.

```bash
# tests
git ls-files 'packages/**/*.test.ts' 'apps/**/*.test.ts' 'tests/**/*.test.ts'

# typecheck, mirroring tsconfig.json's include
git ls-files 'apps/**/*.ts' 'apps/**/*.tsx' 'packages/**/*.ts' 'packages/**/*.tsx'

# the benchmark harness
git ls-files 'benchmarks/**/*.ts' 'scripts/benchmark.ts'
```

```bash
SCOPE_CMD="git ls-files 'benchmarks/**/*.ts' 'scripts/benchmark.ts'"
SCOPE_DIGEST=$(eval "$SCOPE_CMD" | LC_ALL=C sort | sha256sum | cut -d' ' -f1)
```

`sha256sum` over a sorted list, not a count. A count survives a file swap.

### 4. Run it twice

Twice, back to back, on the same tree, with nothing else running.

```bash
RUNLOG1=$(mktemp); RUNLOG2=$(mktemp)
RUN1=$(eval "$CMD" 2>&1 | tee "$RUNLOG1" | <extraction>)
RUN2=$(eval "$CMD" 2>&1 | tee "$RUNLOG2" | <extraction>)
```

Two runs produce three things the loop cannot continue without:

- **`Before`** — the conservative one, per the rule above.
- **`Noise`** — `|Run 2 - Run 1|`. This is the smallest difference this machine
  can express. A later delta at or below it is not a result, and step 6 will say
  so mechanically.
- **`Output line`** — the verbatim line the number came from. Not "the p95 is
  312ms". The line, exactly as printed, including the units and the count.

A metric whose two consecutive runs differ by more than 10% is not stable enough
to test against. Say so in `Not measured` and fix the harness before looping, or
the experiment will measure the machine's weather.

### 5. Record the commit and the tree

```bash
git rev-parse HEAD
git status --porcelain -- . ':!.8si'
```

An empty second command is `clean`. Anything else is listed verbatim in `Tree`,
because a baseline taken over uncommitted edits is a baseline of a tree that does
not exist in git and cannot be reproduced from the log.

### 6. State what the command cannot see

`Not measured` is mandatory. The typecheck above cannot see `benchmarks/`. A test
suite with a filter cannot see the package that was not allowed to run. A timing
harness on a laptop cannot see a cold container. Naming the hole is what stops
the next loop from optimising inside it.

## Output

Write the file, then verify it parses before handing it on:

```bash
F="$D/baseline.md"
for k in Metric Direction Command Extract Scope Before Noise Unit "Output line" "Not measured"; do
  grep -qE "^$k:[[:space:]]*[^[:space:]]" "$F" || { echo "8si-baseline: empty field: $k"; exit 1; }
done
grep -qE '^Before:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$F" || { echo "8si-baseline: Before is not a number"; exit 1; }
grep -qE '^Noise:[[:space:]]*-?[0-9]+(\.[0-9]+)?$'  "$F" || { echo "8si-baseline: Noise is not a number"; exit 1; }
```

## Sufficiency check

`Before` must be the conservative run. This is arithmetic, not judgement:

```bash
R1=$(sed -n 's/^Run 1:[[:space:]]*//p' "$F" | tr -d '[:space:]')
R2=$(sed -n 's/^Run 2:[[:space:]]*//p' "$F" | tr -d '[:space:]')
BEFORE=$(sed -n 's/^Before:[[:space:]]*//p' "$F" | tr -d '[:space:]')
DIR=$(sed -n 's/^Direction:[[:space:]]*//p' "$F" | tr -d '[:space:]')
awk -v r1="$R1" -v r2="$R2" -v b="$BEFORE" -v d="$DIR" 'BEGIN{
  lo = (r1 < r2) ? r1 : r2; hi = (r1 > r2) ? r1 : r2;
  want = (d == "lower") ? lo : hi;
  if (b != want) { printf "Before %s is not the conservative run %s\n", b, want; exit 1 }
}' || exit 1
```

And the digest must reproduce:

```bash
[ "$(eval "$(sed -n 's/^Scope:[[:space:]]*//p' "$F")" | LC_ALL=C sort | sha256sum | cut -d' ' -f1)" \
  = "$(sed -n 's/^Scope digest:[[:space:]]*//p' "$F" | tr -d '[:space:]')" ] \
  || { echo "8si-baseline: scope digest does not reproduce"; exit 1; }
```

## Fail conditions

- **`Command` is `bun run typecheck` and the change is outside `apps/` or
  `packages/`** — the command cannot see the change. Pick a command whose scope
  includes it, or state the exclusion in `Not measured` and stop.
- **`Scope digest` changes between now and step 5** — the file set moved. That is
  a different measurement, not a delta.
- **`Noise` is 0** — a single sample dressed as two. Run it again, or the
  decision rule in step 6 has no floor and every fluctuation becomes a result.
- **`Noise` is more than 10% of `Before`** — the metric is not stable. Fix the
  harness before spending an experiment on it.
- **`Before` is a recalled number** — no command produced it. Delete the file and
  start again.
- **The tree is dirty outside `.8si/`** — commit it or stash it, then re-run, or
  the log cannot reproduce the number.
