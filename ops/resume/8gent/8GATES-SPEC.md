# 8gates — the fail-closed progression control

**Concept spec. No implementation.** Written after James chose 8gates over 8forge, on the argument
that 8gates is closest to what already bit us.

The question 8gates answers, and it answers nothing else:

> **May this advance?**

Not "is this good". Not "does this look right". May *this specific artifact* move from its current
state to the next one, given what has been verified about *it*.

## 1. Why this came first

Everything in this spec is drawn from failures that happened in one working session, each traceable to
an artifact:

| what happened | what was missing |
|---|---|
| A review ran against a branch whose base predated the work it was reviewing | nothing checked that the thing being verified was the thing claimed |
| Expensive model reviews ran before cheap deterministic checks, on branches that would have failed a grep | no ordering rule; cost was spent before the cheap gate |
| A results table reported a five-repeat subset as the file's total | no gate required a claim to cite the artifact it came from |
| A "falsified control" reported zero failures because the mutation never applied | nothing checked that the instrument itself could fail |
| A branch that would have deleted 118 lines of merged work looked like a clean addition | nothing compared the change against the canonical line before proposing it |

Five failures, one shape: **a step advanced on a claim that nothing had checked.** 8gates exists to make
that shape impossible rather than discouraged.

## 2. The two speeds, and why there are exactly two

| tier | what it is | cost | when it runs |
|---|---|---|---|
| **T0 — fast** | deterministic, offline, seconds. Compiles, greps, schema checks, refuse-if-absent checks, the ledger's regressions | ~ seconds | on every change, before anything expensive |
| **T1 — canonical** | the same checks plus everything that requires the real toolchain and the real environment: full suites, cross-platform legs, artifact hashes | minutes | once, immediately before a state transition |

**There is no third tier that is a model.** An LLM review is *evidence* a person may read; it is not a
gate. A gate must be able to refuse without an opinion, because an opinion can be argued with and a hash
cannot. Model output may *inform* a T1 decision; it may never *be* one.

**T0 must come before T1, always.** Tonight's failure was not that the expensive check was wrong — it was
that it ran first, on a branch a grep would have rejected in a second. Ordering is the cheapest possible
correctness and it was absent.

## 3. States

A *candidate* is the thing that wants to advance: a change, an artifact, a claim, a lease release.

| state | means | may leave toward |
|---|---|---|
| `proposed` | exists, nothing verified | `fast-ok` (T0 passes) or `refused` |
| `fast-ok` | T0 passed, **and the tip verified is the tip claimed** | `canonical-ok`, `refused`, or `abandoned` |
| `canonical-ok` | T1 passed on that same tip, nothing has moved since | `locked`, `refused` |
| `locked` | advanced; the epoch is spent | terminal |
| `refused` | a named code, with the evidence | `proposed` (after the cause is fixed) or `abandoned` |
| `abandoned` | withdrawn by a person | terminal |

**Nothing skips a state.** `canonical-ok` is not reachable from `proposed`. A state may only be left if
the verification that admits it was performed **on the candidate as it is at that moment** — see §5.

## 4. Refusal taxonomy

Every refusal carries a code, because "it failed" is not actionable and gets argued with. The codes
below are derived from real failures, not invented.

| code | condition | drawn from |
|---|---|---|
| `STALE-TIP` | the verified object is not the object claimed — base moved, branch rewritten, artifact rebuilt | the review that ran against a pre-merge base |
| `ORDER` | an expensive tier ran without its cheap tier passing first | reviews running before greps |
| `UNCITED-CLAIM` | a report states a number that no committed artifact contains | the 11/15 that was a subset of 11/18 |
| `UNTESTED-INSTRUMENT` | the check cannot be shown to fail: its negative control was not run, or passed | the mutation that never applied and reported zero |
| `REGRESSION` | a guard that previously held no longer does | the fix-regression ledger |
| `NO-DOWNGRADE` | a claim is retracted without a superseding record (8states rule) | — |
| `MISSING-EVIDENCE` | the artifact the claim needs does not exist | the `VOID` cell scored as a failure |
| `UNTRUSTED` | the candidate came from an agent and no T0 has run at all | default posture |

**`UNTESTED-INSTRUMENT` is the one that matters most and is usually missing.** A check that has never
been seen to fail is not a check; it is a green light wired to nothing. This is the gate on the gates.

## 5. The three invariants that make it fail-closed

**I1 — Identity before verification.** Before any check runs, the candidate's identity is recorded: the
tip, the tree, the artifact hash, the epoch. Every tier re-reads that identity when it finishes. If it
moved, the result is discarded and the code is `STALE-TIP`. *A verification that does not name what it
verified cannot be trusted, however expensive it was.*

**I2 — Monotone epochs.** A candidate's epoch only increases. A superseded verification cannot be
replayed onto a later epoch, and a claim cannot be retracted silently — it must be superseded, in public,
with the correction named. *This is the 8states no-downgrade rule, applied to verification results.*

**I3 — Absence is refusal.** A missing artifact, an unreadable log, an unparseable record, an empty
file — each is `MISSING-EVIDENCE`, never a pass and never a skip. The default when the evidence is not
present is *refuse*, and that default is the whole posture.

## 6. Coupling to lease and cycle

Progression is not independent of who holds what.

- **A lease release is a state transition.** It requires T1 on the work that the lease protected.
- **A cycle lock is a state transition.** It requires T1 on the artifact hash the cycle claims, and that
  hash must be the one the build produced, not one restated by the agent.
- **`8gent:locked` is an epoch, not a label.** Setting it without a `canonical-ok` on a named hash is
  itself a refusal (`UNTESTED-INSTRUMENT` if the check did not run; `STALE-TIP` if it ran on something
  else).

The coupling is deliberately one-directional: **8gates may block a lease; a lease may never unblock a
gate.** Whoever wants to advance must satisfy the gate; holding a lease is not a permission.

## 7. The untrusted-output posture

Every artifact from an agent is `UNTRUSTED` until T0 runs. That includes artifacts that *look* like
evidence:

- a summary table — untrusted until its numbers are recomputed from the committed file;
- a test report — untrusted until the test is shown to fail on a broken variant;
- a "verified" claim in a commit message — untrusted until the check it names is re-run.

This is not distrust of the agent; it is the same rule a compiler applies to input it did not write. The
agent benefits: a claim that passes is *stronger* for having been checked.

## 8. The rubric — is a gate real?

Seven tests. A gate that fails any of them is a report, not a gate, and should be labelled as such.

| # | test | why |
|---|---|---|
| 1 | **It can fail.** A deliberately broken candidate produces `refused` with the right code | the only proof a gate exists |
| 2 | **Both ways.** The good candidate passes *and* the bad one fails, on the same instrument, in the same run | one direction proves nothing |
| 3 | **Cheap before expensive.** The ordering is structural, not conventional | the failure that motivated this spec |
| 4 | **Identity-bound.** The result names the tip/hash it verified, and re-verifies identity at the end | `STALE-TIP` is invisible otherwise |
| 5 | **Offline.** No network in T0 or T1, or the network is an explicit, recorded dependency | a gate that needs a service is a service |
| 6 | **Bounded.** A wall cap and a named timeout code; a gate that hangs is `refused`, not pending | silence is not approval |
| 7 | **Reproducible.** Same candidate, same result, twice, with the command quoted | a gate you cannot re-run is an anecdote |

## 9. What 8gates refuses to be

- **Not a dashboard.** One question, one answer, one code. A dashboard is a second front door.
- **Not a model.** Models are evidence. A gate that a persuasive sentence can pass is not a gate.
- **Not a second CI.** T0 is a script; T1 is the CI that already exists. 8gates says *whether and in what
  order*, not *where*.
- **Not a policy engine.** Policies live in 8caps; 8gates only asks whether the policy was verified.
- **Not advisory.** A gate that warns does not gate. If it cannot refuse, delete it and stop paying for
  its maintenance.

## 10. Open questions for the board

1. **Who may author a T0 check?** An agent-authored check that only it passes is a hazard; the rubric's
   test 1 is the guard, but authorship rules may need to be explicit.
2. **What is the canonical record?** Refusals must be recorded somewhere durable and append-only. It could
   be the git history itself, or a ledger like the one the estate already keeps for regressions — the board
   should pick one rather than allow two.
3. **How does a refusal expire?** A fixed cause should flip `refused` → `proposed` automatically on the
   next push, with the old refusal kept. That needs a rule for *when* a refusal is considered addressed —
   a re-run is the obvious answer, but "re-run by whom" is not settled.
4. **Does T1 include the cross-platform legs?** Tonight's parity work says yes for anything claiming
   portability; the cost is real and the board should set the budget rather than discover it.

## 11. What this spec explicitly does not cover

8forge. The provenance manifest is the obvious next question — a binary bound to its 8caps scope and
lockfile — but it means nothing until 8caps exists to bind it to, which is the sequencing James already
named. 8gates can be built and useful before any of that, because its first tier is a script and its
second tier is the CI that already runs.
