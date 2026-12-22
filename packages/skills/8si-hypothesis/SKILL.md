---
name: 8si-hypothesis
description: 8SI step 3 — a falsifiable claim with a numeric target and a kill condition written before the experiment exists
trigger: /8si-hypothesis
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8si-hypothesis

## Inputs

- `.8si/<slug>/signal.md` — the ranked candidates and `Chosen:`.
- `.8si/<slug>/baseline.md` — `Before`, `Direction`, `Unit`, `Command`, `Commit`.
- **SLUG** — the same slug.

**Refusal.** The signal must exist, name a chosen row, and that row must carry a
numeric `Headroom`. A chosen row with no headroom number means the ranking never
happened, and the hypothesis below would be a preference in the shape of a
measurement.

```bash
D=".8si/$SLUG"; S="$D/signal.md"; B="$D/baseline.md"
[ -s "$S" ] || { echo "8si-hypothesis: signal.md missing or empty — run /8si-signal first"; exit 1; }
grep -qE '^Chosen:[[:space:]]*#[0-9]+' "$S" || { echo "8si-hypothesis: signal.md has no Chosen row"; exit 1; }
grep -qE '^Before:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$B" || { echo "8si-hypothesis: baseline has no numeric Before"; exit 1; }

CH=$(sed -n 's/^Chosen:[[:space:]]*#\([0-9]*\).*/\1/p' "$S")
awk -F'|' -v ch="$CH" '
  $2+0 == ch+0 {
    found = 1
    for (i=1;i<=NF;i++) gsub(/^[ \t]+|[ \t]+$/,"",$i)
    if ($7 !~ /^-?[0-9]+(\.[0-9]+)?$/) { printf "row %s headroom %s is not a number\n", $2, $7; bad = 1 }
  }
  END { exit ((found && !bad) ? 0 : 1) }' "$S" || {
  echo "8si-hypothesis: Chosen row #$CH has no numeric headroom"; exit 1; }
```

## What this step must produce

`.8si/<slug>/hypothesis.md` — one claim, one number it must beat, one condition
under which the claim is declared dead, and the commit the claim was written
against.

```
# Hypothesis — <slug>

Signal:        .8si/<slug>/signal.md
Chosen:        #<n> — <candidate>
Claim:         <change X> moves <metric Y> from <A> to <op> <B>, measured by `<command Z>`
A:             <number>
B:             <number>
Command:       <identical string to baseline Command>
Kill:          if After <op> <B> then revert
Kill number:   <B>
Null:          if After is within <noise> of <A>, the change did nothing
Secondary:     <metric that must not degrade>, allowed change <n>
At commit:     <sha>
```

`<op>` is `<=` when lower is better and `>=` when higher is better.

## The failure this prevents

**A hypothesis that cannot fail, so its success means nothing.**

`docs/8mad/phase2-auth/` contains two approved targets for the same quantity:

```bash
sed -n '72p'  docs/8mad/phase2-auth/project-brief.md
# | Auth flow latency | < 3s from code entry to JWT received |
sed -n '224p' docs/8mad/phase2-auth/prd.md
# | Auth flow completion time | < 30s end-to-end |
```

Same flow, ten times apart, and neither names when the clock starts — "code
entry" and "end-to-end" are not timestamps. A run that takes 12 seconds satisfies
the PRD and misses the brief, and both answers are defensible from the approved
set. That is not a target; it is a pair of targets that guarantee one of them is
met.

The same file family closes `epics.md` with `[ ] Anonymous mode fully functional
(no regressions)`. There is no number, so there is no state of the world in which
it is false. A checkbox that cannot be unticked is not a criterion; it is a
sentence that ends a document.

The rule: **a claim names one quantity, two numbers, and a command.** If the claim
can be satisfied by choosing which number to compare against, it is the 3s/30s
document again, and three steps of measurement will produce a result that reads
as evidence and settles nothing.

## Do

### 1. Write the claim as a sentence with slots

```
<change> moves <metric> from <A> to <op><B>, measured by `<command>`
```

- **`<change>`** — a verb phrase naming one mechanism, not a project.
- **`<metric>`** — the exact `Metric:` string from `baseline.md`. Not a synonym.
- **`<A>`** — must equal `Before`. A hypothesis whose starting number differs
  from the baseline is describing a different tree.
- **`<B>`** — one number. Not a range, not "up to", not "at least 20%". A range
  is two targets, and the loop will silently compare against the friendlier one.
- **`<command>`** — the byte-identical string from `Command:`.

### 2. Write the kill condition before the experiment

The kill line states the result at which the change is reverted, and its number
is `B`. Written now, it is a prediction. Written after the measurement, it is a
description of the measurement — which is how "we got 4% and decided that was
good" happens.

```
Kill:          if After >= 250 then revert
```

### 3. Write the null explicitly

`Null:` names the outcome that means nothing happened: `After` within `Noise` of
`A`. Step 6 uses this to return `RERUN` instead of `KEEP`, so the null result
does not get promoted to a win by rounding.

### 4. Name the secondary metric

The change will touch something else. Name what must not degrade and by how much,
before it degrades:

```
Secondary:     test pass count, allowed change 0
Secondary:     tokens per request, allowed change +5%
```

A loop with no secondary metric can improve its number by deleting the feature
that produced it. The secondary is the guard that makes `KEEP` cost something.

### 5. Record the commit the claim was written against

```bash
git rev-parse HEAD
```

It must equal `Commit:` in `baseline.md`. Step 4 requires the experiment's parent
to be this commit, so the claim provably predates the change.

## Sufficiency check

```bash
H="$D/hypothesis.md"
A=$(sed -n 's/^A:[[:space:]]*//p' "$H" | tr -d '[:space:]')
Bv=$(sed -n 's/^B:[[:space:]]*//p' "$H" | tr -d '[:space:]')
BEFORE=$(sed -n 's/^Before:[[:space:]]*//p' "$B" | tr -d '[:space:]')
DIR=$(sed -n 's/^Direction:[[:space:]]*//p' "$B" | tr -d '[:space:]')
CMD=$(sed -n 's/^Command:[[:space:]]*//p' "$B")

# A is the baseline; a different A is a different tree
awk -v a="$A" -v b="$BEFORE" 'BEGIN{ if (a+0 != b+0) { print "A=" a " differs from Before=" b; exit 1 } }' || exit 1

# B is on the better side of A: a target equal to the baseline cannot fail
awk -v a="$A" -v b="$Bv" -v d="$DIR" 'BEGIN{
  if (d == "lower")  { if (!(b < a)) { printf "B=%s is not below A=%s\n", b, a; exit 1 } }
  else               { if (!(b > a)) { printf "B=%s is not above A=%s\n", b, a; exit 1 } }
}' || exit 1

# the claim carries both numbers, the comparison, and the command verbatim
CLAIM=$(sed -n 's/^Claim:[[:space:]]*//p' "$H")
printf '%s\n' "$CLAIM" | grep -Fq "from $A"     || { echo "8si-hypothesis: Claim does not carry A=$A"; exit 1; }
printf '%s\n' "$CLAIM" | grep -Fq "$Bv"         || { echo "8si-hypothesis: Claim does not carry B=$Bv"; exit 1; }
printf '%s\n' "$CLAIM" | grep -Fq "measured by" || { echo "8si-hypothesis: Claim names no measurement"; exit 1; }
printf '%s\n' "$CLAIM" | grep -Fq "$CMD"        || { echo "8si-hypothesis: Claim's command differs from baseline Command"; exit 1; }

# the kill condition exists, carries B, and says what happens
grep -qE '^Kill:.*\brevert\b' "$H"            || { echo "8si-hypothesis: Kill does not say revert"; exit 1; }
grep -qE "^Kill:.*[^0-9.]${Bv}([^0-9.]|$)" "$H" || { echo "8si-hypothesis: Kill does not carry B=$Bv"; exit 1; }
grep -qE '^Null:.*[0-9]' "$H"                  || { echo "8si-hypothesis: Null is not numeric"; exit 1; }
grep -qE '^Secondary:.*[0-9]' "$H"             || { echo "8si-hypothesis: Secondary has no allowed change"; exit 1; }
```

## Fail conditions

- **`B` equals `A`** — the claim asserts no change, so no result can contradict
  it. This is the `[ ] no regressions` checkbox with a number attached.
- **`B` is a range or a percentage of an unstated base** — "20% faster" names no
  end state. Write the end state: `from 312 to 250`.
- **Two targets for one metric** — the 3s/30s document. Pick one, record why, and
  delete the other from the claim.
- **`Kill` names a condition the hypothesis cannot produce** — e.g. `if After >
  B and After < 0`. The kill must be reachable by a null or a regression.
- **`A` differs from `Before`** — the hypothesis was written against a different
  tree than the one that was measured.
- **`Secondary` is absent** — the loop can now win by breaking something, and
  nothing downstream will notice.
