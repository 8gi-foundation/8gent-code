---
name: 8mad-epics
description: 8mad step 5 — epics cut into vertical slices, each shippable and each naming the command that verifies it
trigger: /8mad-epics
tools: [read_file, write_file, search_symbols, run_command]
---

# /8mad-epics

## Inputs

- `docs/8mad/<slug>/prd.md` — the `R` requirements each slice must satisfy.
- `docs/8mad/<slug>/architecture.md` — the `D` decisions and interfaces each slice
  implements against.

**Refusal.** Exit before writing if either predecessor is missing or empty, or if
the architecture has no logged decisions — a plan with no recorded decisions
cannot be sliced coherently, because each slice will silently re-decide them:

```bash
p="docs/8mad/$SLUG/prd.md"; a="docs/8mad/$SLUG/architecture.md"
[ -s "$p" ] || { echo "8mad-epics: prd.md missing or empty — run /8mad-prd first"; exit 1; }
[ -s "$a" ] || { echo "8mad-epics: architecture.md missing or empty — run /8mad-architecture first"; exit 1; }
test "$(grep -cE '^### D[0-9]+' "$a")" -gt 0 || { echo "8mad-epics: architecture has no D entries"; exit 1; }
```

## What this step must produce

`docs/8mad/<slug>/epics.md`, with:

1. **Epics**, each naming the requirements it covers.
2. **Slices** `S<epic>.<n>`, each with: surface completed, requirement IDs, files
   touched, declared dependencies, the **verifying command**, and a done
   condition.
3. **The dependency graph** — edges, printed, from which the order table is
   derived.
4. **The R-coverage table** — every requirement, the slices that satisfy it.
5. **Definition of done per slice** — the verifying command going green with a
   recorded delta. Not a checkbox list.

## The failure this prevents

**Horizontal slices — "all the types, then all the handlers" — that cannot be
tested until the end.**

The recorded `epics.md` sequences its first week as: "Epic 1 (Auth Package) +
Epic 2 (DB Package); Stories 1.5, 1.1, 1.3, 1.2, 1.4 (types first, then infra,
then flow)". That is five stories of type definitions, client setup, a token store
and a state machine. Then:

- `8gent auth login` does not exist until Story 3.1, in week 2.
- The Convex schema in Story 2.1 cannot be exercised without the user record in
  Story 2.2.
- The user record cannot be written without the token from Story 1.3.

So the first week produces five half-systems and zero runnable surfaces. Nothing
in that week can be falsified — which means nothing in it can be found wrong. The
first evidence of whether any of it works arrives after the majority of the work
is done, which is the most expensive possible moment to discover a wrong interface
decision.

There is a second tell in the same file. Story 1.3's acceptance criterion is
"File permissions are 0o600 on fallback file". On NTFS `chmod` is a no-op and the
mode string is emulated, so that check passes without changing an ACL — the
failure `/8dw-falsify` documents. A slice whose verification cannot fail is a
horizontal slice wearing a story number: it looks testable and tests nothing.

## Do

### 1. Slice shape

Every slice answers six questions. If any answer is missing, it is not a slice:

| Field | Question it answers |
|---|---|
| Surface | what can a user do when this lands that they could not do before? |
| Requirements | which `R` IDs does it make true? |
| Files | which paths does it create or change? |
| Depends on | which slices must exist first? |
| Verifies with | which command fails if this slice is wrong? |
| Done when | what does that command print? |

### 2. The vertical test, stated mechanistically

> Stub every other slice. Can this slice's `Verifies with` command run, and can it
> fail for a reason specific to this slice?

If the command needs a later slice to run at all, the two slices are one slice —
merge them. If the command cannot fail, the slice has no verification and needs a
different one.

### 3. Every slice names a command that exists

One of:

- `/8dw fix <target>` — a defect, falsified then closed
- `/8dw audit <target>` — is a control actually reached?
- `/8dw refactor <target>` — behaviour must not change
- `/8stack <type> <target>` — the change crosses layers
- an exact test invocation: the runner, the path, the selector

"Manually test the login" is not a verification. It has no exit code, so it cannot
be automated, recorded or compared, and it will be performed once, by the author,
under time pressure.

### 4. Order comes from edges

Each slice declares `Depends on:`. The order table is a topological sort of those
edges, printed in the document so a reader can check it:

```bash
grep -nE '^\- \*\*Depends on:\*\*|^#### S[0-9]' docs/8mad/$SLUG/epics.md
```

If the graph has a cycle, the slices in the cycle are one slice. If the order
table and the declared edges disagree, the table is wrong — an order chosen by
intuition will place a slice before its dependency at least once.

### 5. Every requirement lands in a slice

```bash
for r in $(grep -oE '^\| R[0-9]+' docs/8mad/$SLUG/prd.md | awk '{print $2}'); do
  grep -qE "\b$r\b" docs/8mad/$SLUG/epics.md || echo "requirement with no slice: $r"
done
```

And the reverse: a slice that satisfies no requirement is scope creep that entered
after the PRD was agreed. Either find its requirement or drop the slice.

### 6. Definition of done is a command plus a delta

Per slice:

```
Done when: `<verifying command>` reports <baseline> -> <now>, and the specific
assertion for <R#> went red under falsification first.
```

Not "code complete". Not a checklist. The recorded definition of done is ten
checkboxes — "All TypeScript, no `any` types", "Offline mode degrades gracefully
(no crashes)" — and no line says who runs what to tick one. A checklist with no
command closes when someone is tired.

## Output

````markdown
# <Slug> — Epics and Slices

**Author:** 8mad Epics
**Date:** <date>
**Status:** Ready for slices

## Epic 1 — <title> (R1, R3)

### S1.1 — <slice name> (R1)

- **Surface:** what a user can do when this lands
- **Files:** `packages/<name>/token-store.ts` (new), `packages/<name>/index.ts`
- **Depends on:** none
- **Verifies with:** `/8dw fix packages/<name>` — falsify `retrieve()` against a
  cleared keychain, then close
- **Done when:** `/8dw confirm` reports `FIXED`, and the token survives a
  terminal restart with no prompt

### S1.2 — <slice name> (R1, R2)

- **Surface:**
- **Files:**
- **Depends on:** S1.1
- **Verifies with:**
- **Done when:**

## Order

| # | Slice | Depends on | Why here |
|---|---|---|---|
| 1 | S1.1 | none | |

## Coverage

| Requirement | Slices |
|---|---|
| R1 | S1.1, S1.2 |
| R2 | S1.2 |
````

## Sufficiency check

```bash
f="docs/8mad/$SLUG/epics.md"
slices=$(grep -cE '^### S[0-9]+\.[0-9]+' "$f")
cmds=$(grep -cE '^\- \*\*Verifies with:\*\* [^ ]' "$f")
echo "slices=$slices verified=$cmds"
test "$slices" -eq "$cmds" || echo "a slice has no verifying command"
```

## Fail conditions

- **A slice has no `Verifies with`** — it will be declared finished by its author.
- **A slice's command cannot run without a later slice** — horizontal cut; merge.
- **A cycle in `Depends on`** — the members are one slice.
- **A requirement appears in no slice** — it will not be built and nobody will
  notice until the gate.
- **A slice satisfies no requirement** — scope that arrived after the PRD.
- **The order table contradicts the declared edges** — the table is decorative.
- **A slice's surface is "internal"** — acceptable only if its command can fail
  meaningfully on its own; otherwise it is a horizontal slice.
