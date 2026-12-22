---
name: 8si-decide
description: 8SI step 6 — KEEP, REVERT or RERUN, computed from the recorded threshold rather than argued
trigger: /8si-decide
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8si-decide

## Inputs

- `.8si/<slug>/hypothesis.md` — `B` (the target) and `Secondary`.
- `.8si/<slug>/baseline.md` — `Before`, `Noise`, `Direction`.
- `.8si/<slug>/measure.md` — `After`, `Delta`, `Comparable`.
- `.8si/<slug>/experiment.md` — `Revert`.

**Refusal.** All four must exist. `After` and `Noise` must be numeric, and
`Comparable` must be `yes`. A decision taken on a non-comparable measurement is a
decision about two different things.

```bash
D=".8si/$SLUG"; B="$D/baseline.md"; H="$D/hypothesis.md"; M="$D/measure.md"; E="$D/experiment.md"
for f in "$B" "$H" "$M" "$E"; do [ -s "$f" ] || { echo "8si-decide: $f missing — run its step first"; exit 1; }; done
grep -qE '^After:[[:space:]]*-?[0-9]+(\.[0-9]+)?$'  "$M" || { echo "8si-decide: measure has no numeric After"; exit 1; }
grep -qE '^Noise:[[:space:]]*-?[0-9]+(\.[0-9]+)?$'  "$M" || { echo "8si-decide: measure has no numeric Noise"; exit 1; }
grep -qE '^Comparable:[[:space:]]*yes' "$M" || { echo "8si-decide: measurement is not comparable — stop"; exit 1; }
grep -qE '^B:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$H"    || { echo "8si-decide: hypothesis has no numeric target"; exit 1; }
```

## What this step must produce

`.8si/<slug>/decide.md` — one of three outcomes, the rule that produced it, and
the arithmetic behind it.

```
# Decision — <slug>

Hypothesis:      .8si/<slug>/hypothesis.md
Measure:         .8si/<slug>/measure.md
Before:          <n>
After:           <n>
Delta:           <n>
Noise:           <n>
Target:          <n>
Secondary check: ok | regressed
Rule:            <which of the four rules fired>
Decision:        KEEP | REVERT | RERUN
Revert:          <command>
Cost:            not an input
Next:            <what the next loop inherits, or what a re-run needs>
```

## The failure this prevents

**Keeping a change because it was expensive to write.**

`docs/8mad/sprint-brief.md:97` records `Estimated: 3-4 hour focused sprint per
gate`. An estimate is a cost, and it is sitting exactly where a result belongs.
Once that number is in the document, the question "did the gate pass?" drifts
into "we spent four hours, so it passed". Nothing in the file prevents it,
because the file has no decision rule — only a schedule.

The repository's benchmark gate already implements the correct shape, and this
step copies it. `benchmarks/gate.ts` compares each category average against
`scores/ledger.json` and calls a change a regression when `delta < -noiseBand`,
with `DEFAULT_NOISE_BAND = 3` (`gate.ts:90`, `gate.ts:210`). There is no branch
in that function for how long the work took.

The failure has a version with a command behind it, and it is worse. `gate.ts`
accepts `--update`, which rewrites the ledger baseline from whatever just ran. A
decision-maker who does not like the comparison can re-freeze the thing being
compared. `scores/ledger.json` currently records `"updatedAt":
"2026-08-27T22:18:50.622Z"` and `"avgScore": 70` over 3 benchmarks; the next
`--update` makes that number whatever the latest run produced, and the regression
disappears without a code change.

So this step refuses two inputs by construction: **effort**, which has no field,
and **a re-frozen baseline**, which the checks below reject. What remains is
arithmetic over numbers that were fixed before the experiment ran.

## The rules, in order

Four rules, evaluated top to bottom. The first that matches is the decision.

| # | Condition | Decision |
|---|---|---|
| 1 | `Secondary check: regressed` | `REVERT` |
| 2 | `Delta < -Noise` | `REVERT` |
| 3 | `-Noise <= Delta <= Noise` | `RERUN` |
| 4 | `Delta > Noise` and `After` reached `B` | `KEEP` |
| 5 | `Delta > Noise` and `After` did not reach `B` | `REVERT` |

`Delta` is improvement, as computed in step 5: positive means the metric moved
the way `Direction` says is better.

Rule 1 exists because a loop that improves its number by degrading something else
has not improved the system. Rule 3 exists because a delta inside the machine's
own noise is not a result; the loop cannot tell yet, so it says so. Rule 5 is the
one that costs something: a partial win against an unmet claim is a false
hypothesis, and keeping it is how "we got 4%" becomes the answer to "did it
work?".

There is no fifth column. "Keep for now and revisit" is rule 3 or rule 5, and
writing it as its own verdict is how the decision gets postponed until nobody
remembers the baseline.

## Do

### 1. Read the threshold from the files, not from the session

```bash
DIR=$(sed -n 's/^Direction:[[:space:]]*//p' "$B" | tr -d '[:space:]')
BEFORE=$(sed -n 's/^Before:[[:space:]]*//p' "$B" | tr -d '[:space:]')
NOISE=$(sed -n 's/^Noise:[[:space:]]*//p' "$B" | tr -d '[:space:]')
AFTER=$(sed -n 's/^After:[[:space:]]*//p' "$M" | tr -d '[:space:]')
DELTA=$(sed -n 's/^Delta:[[:space:]]*//p' "$M" | tr -d '[:space:]')
TARGET=$(sed -n 's/^B:[[:space:]]*//p' "$H" | tr -d '[:space:]')

# Run the secondary measurement named in hypothesis.md's Secondary line, now.
# The value below is its result, not a reading of a file this step has not written.
SEC=ok            # or: SEC=regressed
```

### 2. Apply the rules

```bash
if [ "$SEC" = "regressed" ]; then
  DEC=REVERT; RULE="rule 1: secondary metric regressed"
elif awk -v i="$DELTA" -v n="$NOISE" 'BEGIN{exit !(i < -n)}'; then
  DEC=REVERT; RULE="rule 2: delta $DELTA < -noise $NOISE"
elif awk -v i="$DELTA" -v n="$NOISE" 'BEGIN{exit !(i <= n)}'; then
  DEC=RERUN;  RULE="rule 3: delta $DELTA within noise $NOISE"
elif awk -v a="$AFTER" -v t="$TARGET" -v d="$DIR" 'BEGIN{exit !((d=="lower")?(a<=t):(a>=t))}'; then
  DEC=KEEP;   RULE="rule 4: delta $DELTA > noise $NOISE, after $AFTER reached target $TARGET"
else
  DEC=REVERT; RULE="rule 5: delta $DELTA > noise $NOISE, after $AFTER missed target $TARGET"
fi
printf '%s\n%s\n' "$DEC" "$RULE"
```

### 3. Carry the revert command forward

```bash
REVERT=$(sed -n 's/^Revert:[[:space:]]*//p' "$E")
```

It is written into the decision and then into the log. A `REVERT` outcome that
cannot name its command is a note, not a decision.

### 4. State what the next loop inherits

`Next:` is one line:

- `KEEP` — the new baseline is this tree, and the next loop's `Before` starts from
  `After`. Name the term the next loop should look at.
- `REVERT` — the tree returns to the baseline commit, and the next loop starts
  from `Before` with a different candidate. Name what the measurement ruled out.
- `RERUN` — the tree stays, the hypothesis stays, and the measurement is repeated
  with the specific change that would separate the signal from the noise: more
  runs, a quieter machine, a larger sample.

## Checks

The recorded `Decision` must equal the computed one. A decision written by hand
and an arithmetic check disagreeing is the failure this step exists to prevent,
so the step compares them rather than trusting either.

```bash
F="$D/decide.md"
REC=$(sed -n 's/^Decision:[[:space:]]*//p' "$F" | tr -d '[:space:]')
DEV=$(sed -n 's/^Delta:[[:space:]]*//p' "$F" | tr -d '[:space:]')

[ "$DEV" = "$DELTA" ] || { echo "8si-decide: recorded Delta $DEV differs from measure $DELTA"; exit 1; }
[ "$REC" = "$DEC" ]   || { echo "8si-decide: recorded Decision $REC but rules give $DEC"; exit 1; }

# the secondary result is the measurement's, and is one of two values
SECF=$(sed -n 's/^Secondary check:[[:space:]]*//p' "$F" | tr -d '[:space:]')
case "$SECF" in ok|regressed) ;; *) echo "8si-decide: Secondary check must be ok or regressed"; exit 1 ;; esac
[ "$SECF" = "$SEC" ] || { echo "8si-decide: recorded secondary result differs from the measurement"; exit 1; }

# the threshold was not rewritten after the result
[ "$(sed -n 's/^Target:[[:space:]]*//p' "$F" | tr -d '[:space:]')" = "$TARGET" ] || {
  echo "8si-decide: Target differs from the hypothesis — the goalposts moved"; exit 1; }
[ "$(sed -n 's/^Noise:[[:space:]]*//p' "$F" | tr -d '[:space:]')" = "$NOISE" ] || {
  echo "8si-decide: Noise differs from the baseline"; exit 1; }

# the baseline was not re-frozen to meet the result
git diff --name-only "$(sed -n 's/^Commit:[[:space:]]*//p' "$E" | tr -d '[:space:]')"..HEAD \
  | grep -qE '^(scores/ledger\.json|\.8si/'$SLUG'/baseline\.md)$' && {
    echo "8si-decide: a baseline record changed after the experiment"; exit 1; }

# effort has no field, and the decision file says so
grep -qE '^Cost:[[:space:]]*not an input[[:space:]]*$' "$F" || {
  echo "8si-decide: Cost line missing — remove the effort argument or the decision"; exit 1; }
```

## Fail conditions

- **`Decision` disagrees with the rules** — one of them is wrong, and the
  arithmetic is the one that was fixed before the result was known.
- **`Target` differs from the hypothesis** — the threshold was adjusted after the
  measurement. That is the `--update` failure with extra steps.
- **`Secondary check` was left as `ok` without running the secondary measurement**
  — the guard was asserted, not applied. Run it or mark the loop unproven.
- **`REVERT` is chosen and no command is recorded** — the tree keeps the change
  regardless, because nobody wrote down how to remove it.
- **`RERUN` is chosen without naming what would separate signal from noise** — the
  next run repeats the same indistinguishability and produces the same verdict.
- **The decision cites hours, files, or diff size** — cost is not evidence. Delete
  the sentence; the rules do not read it.
