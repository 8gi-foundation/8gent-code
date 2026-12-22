---
name: 8mad-edgecases
description: 8mad step 6 — the edge-case catalog, written before implementation, six classes per surface
trigger: /8mad-edgecases
tools: [read_file, write_file, search_symbols, run_command]
---

# /8mad-edgecases

## Inputs

- `docs/8mad/<slug>/epics.md` — one row per slice, because a slice is the unit
  that gets verified.
- `docs/8mad/<slug>/prd.md` — the requirement each surface has to keep true at the
  edges.

**Refusal.** Exit before writing if the epics file is missing, empty, or contains
no slices:

```bash
e="docs/8mad/$SLUG/epics.md"
[ -s "$e" ] || { echo "8mad-edgecases: epics.md missing or empty — run /8mad-epics first"; exit 1; }
test "$(grep -cE '^### S[0-9]+\.[0-9]+' "$e")" -gt 0 || { echo "8mad-edgecases: epics.md has no slices"; exit 1; }
[ -s "docs/8mad/$SLUG/prd.md" ] || { echo "8mad-edgecases: prd.md missing"; exit 1; }
```

## What this step must produce

`docs/8mad/<slug>/edge-case-catalog.md`, in the shape the repository already uses
for `loop-stop-conditions/`:

1. **A severity scale**, written down, so `P1` means one thing across every entry.
2. **Entries `E1`…`En`**, each with class, severity, required behaviour, detection,
   the slice that covers it, and — where detection does not exist yet — the gap.
3. **Six classes per surface**: empty, one, many, the boundary, the failure, the
   retry.
4. **A summary matrix** — one row per entry, sortable, so coverage is countable.
5. **A recommended priority** — derived from severity and from which slices are
   unblocked, not from enthusiasm.

## The failure this prevents

**Edge cases found in production because only the happy path was specified.**

The recorded phase-2 plan specifies the device flow happy path four times over: a
nine-step sequence, a five-actor sequence diagram, a token lifecycle diagram, and
a startup-check diagram. The whole of failure handling is one bullet in Story 1.2:

> Handles all error states: slow_down, authorization_pending, expired_token,
> access_denied

No expected behaviour is given for any of the four. That bullet reads as complete
and specifies nothing:

- `slow_down` means the poll interval must **increase**. A client that folds it
  into `authorization_pending` polls faster, is rate-limited, and with
  `expires_in: 900` and `interval: 5` spends all 180 polls doing it.
- `access_denied` means the user said no. A client that retries it produces an
  unbounded prompt loop — a loop the same plan's companion catalog lists as a P0
  failure for agent runs, without connecting the two.

Meanwhile `architecture.md` promises "If refresh fails, degrade to anonymous
(never crash)" and no story, no acceptance criterion and no test covers the
refresh-fails path. The promise is prose with no gate.

Edge cases arrive in production exactly where a diagram stopped being drawn. The
only defence is to draw them before the code exists, while they are still cheap.

## The six classes

For **each surface**, all six. If a class genuinely does not apply, write the
reason — an omitted class and an inapplicable class look identical in a file.

| Class | The case | What it catches |
|---|---|---|
| **empty** | zero items: no token, no users, no sessions, empty history | code that assumes at least one |
| **one** | exactly one: a single record, a single page, a single model | `.map`/`.reduce` assumptions that pass by accident with two |
| **many** | enough to page, rate-limit or overflow: name the number | unbounded growth, N+1 queries, a status bar that wraps |
| **the boundary** | the value exactly at the limit and one past it | off-by-one, `>=` versus `>`, token expiring at second zero |
| **the failure** | the dependency is down, 500s, hangs, or returns 200 with the wrong shape | the error path nobody wrote |
| **the retry** | the same operation delivered twice | double submit, a cron that fires twice at midnight, a poll that continues after success |

## Do

### 1. Enumerate surfaces from slices, not from epics

One row per `S` slice. An epic is too coarse: "auth" has a CLI surface, a network
surface, a storage surface and a status-bar surface, and they fail differently.

### 2. Fill six classes per surface

List the surfaces from the epics file, then write six entries for each:

```bash
grep -oE '^### S[0-9]+\.[0-9]+' docs/8mad/$SLUG/epics.md | awk '{print $2}'
```

Open the catalogue with a coverage table whose rows are those slices and whose
columns are the six classes. The table is what makes a missing class a blank cell
rather than an absence nobody notices. The command that enforces it runs in
Sufficiency check, once the file exists.

### 3. Detection must distinguish

A detection is a command whose output changes when the case is mishandled:

```bash
grep -n "slow_down" packages/auth/device-flow.ts
```

A hit inside a `switch` with no `case` for it is a detection result: the server
sent the code, and the client fell through to the default. "Should handle
gracefully" is not a detection.

Where no detection exists, write `None currently` and name the slice that must
create one. The recorded catalog is honest in exactly this way — half its entries
read `None currently`, and that column is the most useful part of the document. A
blank would read as covered.

### 4. Severity, against a written scale

| Level | Label | Meaning |
|---|---|---|
| P0 | Critical | data loss, cost explosion, or a hang |
| P1 | High | user-visible failure or unbounded resource use |
| P2 | Medium | recoverable, visible, annoying |
| P3 | Low | inefficiency not worth blocking on |

An entry without a severity is sorted last by accident.

### 5. Required behaviour, not just the trigger

Each entry states what must happen, in one sentence that a test could assert. "On
`slow_down`, double the poll interval up to 60s and continue until `expires_in`
elapses" is assertable. "Handle rate limiting" is not.

### 6. Freeze at slice start

The catalog is written **before** the slice is implemented. Entries discovered
during implementation are appended with `found during S<n>` and the plan is
corrected. An absorbed edge case is one that appears fixed while nothing about the
plan changed — the same defect, now undocumented.

Check the ordering, because it is mechanical:

```bash
echo "catalog: $(git log -1 --format=%cI -- docs/8mad/$SLUG/edge-case-catalog.md)"
echo "slice:   $(git log -1 --format=%cI -- <slice file>)"
```

If the slice's commit predates the catalog's, the catalog was written after the
code. Say so in the file rather than backdating the claim.

## Output

````markdown
# <Slug> — Edge Case Catalog

**Status:** Draft
**Owner:** 8mad Edge Cases
**Created:** <date>

## Severity scale

| Level | Label | Meaning |
|---|---|---|
| P0 | Critical | |
| P1 | High | |
| P2 | Medium | |
| P3 | Low | |

## Coverage

| Surface | empty | one | many | boundary | failure | retry |
|---|---|---|---|---|---|---|
| S1.1 | E1 | E2 | E3 | E4 | E5, E6 | E7 |
| S1.2 | | | | | | |

## Entries

### E1 — <the case in one line>

**Class:** empty
**Surface:** S1.1 — <slice name>
**Severity:** P0
**Detection:** `<command>` or `None currently`
**Required behaviour:** <one assertable sentence>
**Gap:** <what does not exist yet, and which slice creates it>

### E2 — <the case in one line>

**Class:** boundary
...

## Summary matrix

| ID | Surface | Class | Severity | Detection | Status |
|---|---|---|---|---|---|
| E1 | S1.1 | empty | P0 | `<command>` | present |
| E2 | S1.1 | boundary | P1 | None currently | missing |

## Recommended priority

1. <entry> — <why first, in terms of severity and blocked slices>
````

## Sufficiency check

```bash
f="docs/8mad/$SLUG/edge-case-catalog.md"
e="docs/8mad/$SLUG/epics.md"
entries=$(grep -cE '^### E[0-9]+' "$f")
dets=$(grep -c '^\*\*Detection:\*\*' "$f")
echo "entries=$entries detections=$dets"
for k in empty one many boundary failure retry; do
  printf '%s=%s ' "$k" "$(grep -c "^\*\*Class:\*\* $k" "$f")"
done; echo
for s in $(grep -oE '^\*\*Surface:\*\* S[0-9]+\.[0-9]+' "$f" | awk '{print $2}' | sort -u); do
  grep -qE "^### $s" docs/8mad/$SLUG/epics.md || echo "catalog cites a missing slice: $s"
done
for s in $(grep -oE '^### S[0-9]+\.[0-9]+' "$e" | awk '{print $2}'); do
  grep -q "^\*\*Surface:\*\* $s" "$f" || echo "surface with no edge cases: $s"
done
awk '/^\*\*Surface:\*\*/{s=$2} /^\*\*Class:\*\*/{k=s "\034" $2; c[k]=1} END{for (k in c){split(k,a,"\034"); n[a[1]]++} for (x in n) if (n[x]<6) print "surface short of a class: " x " (" n[x] "/6)"}' "$f"
```

`entries` must equal `dets`, every class must be greater than zero, and every
surface must reach six.

## Fail conditions

- **A surface has fewer than six entries and no written reason** — the missing
  classes are indistinguishable from unconsidered ones.
- **A class count is zero** — that class was not thought about.
- **`Detection` says "should"** — it is a wish, not a detection.
- **An entry names no surface** — it cannot be assigned to a slice, so it cannot
  be verified with one.
- **An entry has no severity** — it sorts last by accident.
- **The catalog was written after the slice shipped** — it is a description of
  behaviour, not a specification of it, and the plan was never corrected.
