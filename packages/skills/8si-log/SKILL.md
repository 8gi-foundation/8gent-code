---
name: 8si-log
description: 8SI step 7 — append the experiment to the JSONL record, with the command, extract rule and commit that let anyone replay it
trigger: /8si-log
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8si-log

## Inputs

- `.8si/<slug>/baseline.md` — `Metric`, `Direction`, `Unit`, `Command`,
  `Extract`, `Scope digest`, `Before`, `Noise`.
- `.8si/<slug>/hypothesis.md` — `Claim`, `B`.
- `.8si/<slug>/experiment.md` — `Commit`, `Revert`.
- `.8si/<slug>/measure.md` — `After`, `Delta`.
- `.8si/<slug>/decide.md` — `Decision`.
- `.8si/log.jsonl` — the append-only record; created if absent.

**Refusal.** Every artefact must exist and the decision must be one of three
values. A log line written before a decision is a note; a log line with a fourth
value is a decision that has not been made.

```bash
D=".8si/$SLUG"
for f in baseline hypothesis experiment measure decide; do
  [ -s "$D/$f.md" ] || { echo "8si-log: $f.md missing — the loop is not finished"; exit 1; }
done
case "$(sed -n 's/^Decision:[[:space:]]*//p' "$D/decide.md" | tr -d '[:space:]')" in
  KEEP|REVERT|RERUN) ;;
  *) echo "8si-log: decide.md has no KEEP/REVERT/RERUN"; exit 1 ;;
esac
grep -qE '^Commit:[[:space:]]*[0-9a-f]{7,}' "$D/experiment.md" || { echo "8si-log: no experiment commit"; exit 1; }
grep -qE '^After:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$D/measure.md" || { echo "8si-log: measure has no numeric After"; exit 1; }
grep -qE '^Delta:[[:space:]]*-?[0-9]+(\.[0-9]+)?$' "$D/measure.md" || { echo "8si-log: measure has no numeric Delta"; exit 1; }
```

## What this step must produce

Exactly one line appended to `.8si/log.jsonl`:

```json
{"id":"<slug>@<commit>","ts":"<ISO 8601 UTC>","slug":"...","metric":"...","direction":"lower|higher","unit":"...","command":"...","extract":"...","scope_digest":"...","before":0,"after":0,"delta":0,"noise":0,"target":0,"decision":"KEEP|REVERT|RERUN","commit":"...","revert":"...","claim":"...","supersedes":null,"note":"..."}
```

One JSON object per line, one experiment per object, appended and never edited.
The file is the record that outlives the tree, the branch and the assistant.

## The failure this prevents

**An improvement nobody can reproduce, which is indistinguishable from one that
never happened.**

`benchmark-results.json` records `"timestamp": "2026-03-10T22:17:51.107Z"` and a
list of `{name, traditional, astFirst, savings}` objects. It does not record the
commit it was measured on, the command line that produced it, or the extraction
that turned output into numbers:

```bash
node -e 'const j=require("./benchmark-results.json");
console.log("top-level:", Object.keys(j).join(", "));
console.log("row keys: ", Object.keys(j.results[0]).join(", "))'
# top-level: timestamp, results, summary
# row keys:  name, traditional, astFirst, savings
```

The numbers are real. The tree they describe is not in the file, so a reader
cannot tell whether 2199 tokens is this code, last quarter's code, or a branch
that was never merged — and the file's own date is eight months behind HEAD.

`benchmarks/results.tsv` has the same hole in a different shape. Its header is
`iteration, benchmark, claude_score, 8gent_score, gap, status, changes`: no
commit, no command, no extract rule. Eighteen of its 1822 lines are annotations
beginning `//`, so even the row count is ambiguous without knowing the parser
(`benchmarks/gate.ts:113` drops them; `awk 'END{print NR}'` counts them). A record
whose producer cannot be reconstructed is a story with numbers in it.

The same failure appears in the `/8dw` record: a "343-line diff" was asserted with
no command behind it, and the files were byte-identical. There was nothing to
replay, so there was no way to discover that the claim was empty.

This step fixes it by putting the four things needed for a replay on one line:
the **commit**, the **command**, the **extract rule**, and the **scope digest**.
Anyone with the repository can now reconstruct the measurement without asking
the person who ran it.

## Do

### 1. Build the line from the files, never from memory

Every field is read with `sed` from the artefact that already holds it. Nothing
is retyped, because a retyped number is a second measurement.

```bash
f() { sed -n "s/^$2:[[:space:]]*//p" "$1" | sed 's/[[:space:]]*$//'; }
n() { f "$1" "$2" | tr -d '[:space:]'; }

COMMIT=$(n "$D/experiment.md" Commit)
ID="$SLUG@$COMMIT"

jq -cn \
  --arg id "$ID" \
  --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg slug "$SLUG" \
  --arg metric "$(f "$D/baseline.md" Metric)" \
  --arg direction "$(n "$D/baseline.md" Direction)" \
  --arg unit "$(f "$D/baseline.md" Unit)" \
  --arg command "$(f "$D/baseline.md" Command)" \
  --arg extract "$(f "$D/baseline.md" Extract)" \
  --arg scope_digest "$(n "$D/baseline.md" 'Scope digest')" \
  --argjson before "$(n "$D/baseline.md" Before)" \
  --argjson noise "$(n "$D/baseline.md" Noise)" \
  --argjson after "$(n "$D/measure.md" After)" \
  --argjson delta "$(n "$D/measure.md" Delta)" \
  --argjson target "$(n "$D/hypothesis.md" B)" \
  --arg decision "$(n "$D/decide.md" Decision)" \
  --arg commit "$COMMIT" \
  --arg revert "$(f "$D/experiment.md" Revert)" \
  --arg claim "$(f "$D/hypothesis.md" Claim)" \
  --arg supersedes "${SUPERSEDES:-}" \
  --arg note "${NOTE:-}" \
  '{id:$id, ts:$ts, slug:$slug, metric:$metric, direction:$direction, unit:$unit,
    command:$command, extract:$extract, scope_digest:$scope_digest,
    before:$before, after:$after, delta:$delta, noise:$noise, target:$target,
    decision:$decision, commit:$commit, revert:$revert, claim:$claim,
    supersedes:(if $supersedes == "" then null else $supersedes end),
    note:$note}' \
  >> .8si/log.jsonl
```

`--argjson` on a non-number fails loudly instead of writing a string where a
number belongs. That is the point: the log rejects malformed entries at write
time, not at the query that needed them six weeks later.

### 2. Refuse a duplicate, and allow a correction

```bash
[ -f .8si/log.jsonl ] || : > .8si/log.jsonl
EXISTS=$(jq -s --arg id "$ID" 'map(select(.id == $id)) | length' .8si/log.jsonl)
if [ "$EXISTS" != "0" ]; then
  [ -n "${SUPERSEDES:-}" ] || {
    echo "8si-log: $ID already logged — pass SUPERSEDES=<id> to append a correction"; exit 1; }
fi
```

A correction is a new line whose `supersedes` names the line it corrects. The
old line stays. `jq -s 'group_by(.id) | map(last)'` is the current view; the file
is the history.

### 3. Validate the line that was written

```bash
tail -1 .8si/log.jsonl | jq -e '
  (.id and .commit and .command and .extract and .revert)
  and (.before|type=="number") and (.after|type=="number")
  and (.delta|type=="number")  and (.noise|type=="number")
  and (.decision == "KEEP" or .decision == "REVERT" or .decision == "RERUN")
' >/dev/null || { echo "8si-log: appended line does not parse as a record"; exit 1; }
```

### 4. Prove the record can be replayed

For a `KEEP`, replay the measurement from the log line alone. This is the check
that separates a record from a claim.

```bash
LINE=$(tail -1 .8si/log.jsonl)
CMD=$(jq -r '.command' <<<"$LINE")
EX=$(jq -r '.extract' <<<"$LINE")
WANT=$(jq -r '.after' <<<"$LINE")
GOT=$(eval "$CMD" 2>&1 | eval "$EX")

awk -v g="$GOT" -v w="$WANT" -v n="$(jq -r '.noise' <<<"$LINE")" 'BEGIN{
  d = (g > w) ? g - w : w - g;
  if (d > n) { printf "replay %s differs from logged %s by %s, beyond noise %s\n", g, w, d, n; exit 1 }
}' || exit 1
```

If the current tree has moved past the experiment commit, replay the commit
itself in a throwaway worktree:

```bash
WT=$(mktemp -d)/replay
git worktree add --detach "$WT" "$(jq -r '.commit' <<<"$LINE")"
ln -sfn "$PWD/node_modules" "$WT/node_modules" 2>/dev/null || true
( cd "$WT" && eval "$CMD" ) 2>&1 | eval "$EX"
git worktree remove --force "$WT"
```

A replay that cannot be produced is a failure of this step, not of the log: the
line is missing something, and the missing field is the one to add.

## Queries the log must answer

```bash
# everything measured, newest last
jq -r '[.ts, .id, .decision, .before, .after, .delta, .noise] | @tsv' .8si/log.jsonl

# current view, corrections applied
jq -s 'group_by(.id) | map(last) | .[] | [.id, .decision, .delta] | @tsv' .8si/log.jsonl

# every kept change, with the command that reproduces it
jq -r 'select(.decision=="KEEP") | [.commit, .metric, .before, .after, .command] | @tsv' .8si/log.jsonl

# every experiment that was reverted, so it is not retried by accident
jq -r 'select(.decision=="REVERT") | [.claim, .delta] | @tsv' .8si/log.jsonl
```

**Do not sum `delta` across lines.** Each delta is relative to its own `before`
on its own tree. A total is only meaningful along a chain of `KEEP`s where each
line's `before` equals the previous line's `after`, and that chain is a query, not
an addition:

```bash
jq -s 'map(select(.decision=="KEEP")) | sort_by(.ts)
  | reduce .[] as $r ({chain:[], last:null};
      if .last == null or .last == $r.before
      then {chain:(.chain + [$r.id]), last:$r.after}
      else . end) | .chain' .8si/log.jsonl
```

## Fail conditions

- **A field is retyped rather than read from its artefact** — it is a second
  measurement, and the two will disagree eventually.
- **`commit` is a branch name or `HEAD`** — a moving reference cannot be replayed.
  The log stores the sha.
- **`extract` is empty** — the command's output can be read two ways, and the
  line no longer determines the number.
- **The same `id` is appended twice without `supersedes`** — the file now holds
  two records of one experiment, and a reader cannot tell which is current.
- **An existing line is edited** — the history is rewritten and every earlier
  citation of it now points at different bytes.
- **A `KEEP` line was written without running the replay** — the record asserts a
  reproducibility nobody has tested, which is the `benchmark-results.json` failure
  with more fields.
