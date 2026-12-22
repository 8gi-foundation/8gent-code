---
name: 8mad-architecture
description: 8mad step 4 — components, interfaces, data shapes, and a decision log with reversal conditions
trigger: /8mad-architecture
tools: [read_file, write_file, list_files, search_symbols, run_command]
---

# /8mad-architecture

## Inputs

- `docs/8mad/<slug>/prd.md` — the `R` requirements that force each component.
- `docs/8mad/<slug>/scope.md` — the boundary test and exclusions.
- The repository, because every symbol this document names must resolve to a file.

**Refusal.** Exit before writing if the PRD is missing, empty, or has no
requirement rows:

```bash
p="docs/8mad/$SLUG/prd.md"
[ -s "$p" ] || { echo "8mad-architecture: prd.md missing or empty — run /8mad-prd first"; exit 1; }
test "$(grep -cE '^\| R[0-9]+' "$p")" -gt 0 || { echo "8mad-architecture: prd.md has no R-IDs"; exit 1; }
```

## What this step must produce

`docs/8mad/<slug>/architecture.md`, with:

1. **Package and module tree** — files to be created, each marked new.
2. **Components and interfaces** — for each, the exported names and signatures,
   each either verified in the tree or marked as created by a named `R`.
3. **Data shapes** — tables or schemas, with every index attached to the query it
   serves.
4. **The decision log** — `D1`…`Dn`, each with decision, alternatives, why, and
   what would reverse it.
5. **Behaviour tables** — offline, failure and security paths, with the failure
   behaviour named per row.
6. **Dependencies** — pinned, with the reason for the pin.

## The failure this prevents

**An interface chosen in code that was never written down, so the next agent
re-decides it differently.**

The recorded `architecture.md` has the defect in four consecutive lines. Line 254
notes that `StatusBar`/`EnhancedStatusBar` were retired in 0.13.0 and replaced by
`AgentInstrumentStrip`. Line 258 then defines:

```typescript
interface EnhancedStatusBarProps {
  authUser?: { displayName: string; plan: string } | null;
}
```

for the retired component — and `epics.md` Story 4.1 tells the implementer to
"follow existing status bar component patterns". The next agent greps
`EnhancedStatusBarProps`, finds no such type, and invents a prop shape. Or they
attach `authUser` to `AgentInstrumentStrip` under a name the status provider never
passes, and the field is silently `undefined` for a week.

This is not documentation debt. It is the **same decision made twice, differently,
by two agents who could not see each other**. An interface that exists only in
prose is not an interface; it is a rumour with a code fence around it.

The second half of the same failure is the decision log. The recorded document
has a `Technology Choices` table that gives a rationale per row and no
alternatives and no reversal:

```bash
grep -c "Alternatives" docs/8mad/phase2-auth/architecture.md   # 0
```

So when Clerk's device endpoint returns 429 for an hour, nothing in the plan says
whether a self-hosted provider was considered, or on what evidence it lost. A
decision with no alternative is a preference. A decision with no reversal
condition is an assumption.

## Do

### 1. Read the tree before naming anything

```bash
ls packages/ apps/ 2>/dev/null
grep -rn "^export " packages/*/index.ts 2>/dev/null | head -40
```

### 2. Every symbol resolves or is declared new

Before writing a type or function name, run the grep:

```bash
grep -rn "AgentInstrumentStrip" apps/tui/src | head
```

- A hit: cite the path and line.
- No hit, and the code must be created: write `(new, R<n>)` beside it, naming the
  requirement that forces it.
- No hit and no requirement: delete it. That is a hallucinated symbol, and it is
  worse than a gap because the next agent will implement against it.

### 3. Interfaces are signatures, not descriptions

"The auth module handles tokens" is not an interface. This is:

```typescript
export interface TokenStore {
  store(token: string): Promise<void>;
  retrieve(): Promise<string | null>;
  clear(): Promise<void>;
  exists(): Promise<boolean>;
}
```

Every consumer-facing name in the document must be greppable. If a caller cannot
`import` it from the stated path, the section is incomplete.

### 4. Data shapes carry their indexes and the query each serves

```typescript
users: defineTable({ /* ... */ })
  .index("by_clerkId", ["clerkId"])       // serves getUserByClerkId (R4)
  .index("by_email", ["email"])           // no named query — remove or justify
```

An index with no named query is write cost with no read benefit. If the query is
not in the PRD, the index is speculative and should be absent until it is.

### 5. The decision log, in the fixed format

Every decision gets four fields. All four are mandatory.

```markdown
### D3 — Token storage is the OS keychain, with an encrypted-file fallback

- **Decision:** read and write the JWT through `security` on macOS; AES-256-GCM
  file with host-derived key elsewhere.
- **Alternatives:** (a) encrypted file everywhere; (b) environment variable;
  (c) keychain only, with no fallback.
- **Why:** the keychain is OS-managed and survives updates; (b) leaks the token
  into any child process that inherits the environment, which the secrets layer
  already refuses to do.
- **What would reverse it:** a supported CI target with no keychain and no stable
  host identity — the file fallback's key derivation is host-bound, so the token
  is unreadable across machines. Then (a), with an explicit passphrase.
```

Two alternatives minimum. "Alternatives: none considered" is an admission that the
decision is not a decision, and the gate scores it as a failure.

The reversal line is the one that earns the format its place. It says what
evidence would change the answer, which is what lets a later agent reopen `D3`
without relitigating it.

### 6. Behaviour tables name the failure behaviour

Every row states what happens when the thing fails, not what happens when it
works. "No internet, valid token: authenticated against the cached user, session
tracking queued" is a behaviour. "Handles offline gracefully" is a hope.

### 7. Dependencies pinned

A version range is a decision about upgrade risk; if it is not in a `D` entry, pin
it exactly and say why.

## Output

~~~~markdown
# <Slug> — Technical Architecture

**Author:** 8mad Architect
**Date:** <date>
**Status:** Draft

## Package structure

```
packages/<name>/          <-- new
  index.ts                <-- public API
```

## Components and interfaces

### <name> (`packages/<name>/index.ts`)

```typescript
export interface <Name> { /* signatures */ }
```

## Data shapes

<table or schema, with indexes and the query each serves>

## Decision log

### D1 — <the decision in one line>
- **Decision:**
- **Alternatives:** (a) … ; (b) …
- **Why:**
- **What would reverse it:**

## Behaviour

| Scenario | Behaviour |
|---|---|
| <failure> | |

## Dependencies

| Package | Version | Why pinned |
|---|---|---|
~~~~

## Sufficiency check

```bash
f="docs/8mad/$SLUG/architecture.md"
test "$(grep -cE '^### D[0-9]+' "$f")" -eq "$(grep -c 'What would reverse it' "$f")" \
  || echo "a decision is missing its reversal condition"
awk '/\*\*Alternatives:\*\*/ && gsub(/\([a-z]\)/, "&") < 2 { print "fewer than two alternatives: " $0 }' "$f"
```

## Fail conditions

- **A symbol has no repository hit and no `(new, R#)` marker** — it is invented,
  and the next agent will build against it.
- **An interface block describes rather than declares** — no importable names, no
  interface.
- **A `D` entry has fewer than two alternatives** — it is a preference.
- **A `D` entry has no reversal condition** — it cannot be reopened on evidence,
  only on seniority.
- **An index serves no named query** — write cost with no read beneficiary.
- **The architecture contradicts an `R`** — stop; the contradiction is either a
  withdrawn requirement or a component that needs a new one. Resolve upstream.
