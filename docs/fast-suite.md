# Plan: the fast suite — two lanes, one command

**Phase 1 of the ADW pipeline (Plan).** Nothing is built until this is approved.

## The measurement

From the Linux CI run `46143927498` (`8gi-foundation/8gent-code`), 961 test files:

| | |
|---|---|
| total measured test time | **1306 s** (21.8 min of test time; the job takes ~25 min) |
| `apps/tui` | **580 s — 44% of everything** |
| `packages/eight` | 272 s — 21% |
| `packages/daemon` | 101 s — 8% |
| `packages/permissions` | 60 s — 5% |
| tests taking over 1 second | **240 of them, together 1030 s — 79% of the suite** |

The twelve slowest individual tests, 14–28 s each:

```
27.8 s  after a turn              20.0 s  cache affinity
27.6 s  after a throw             19.4 s  every listed ...
21.9 s  incremental ...           17.7 s  after the ta...
21.2 s  a provider t...           16.0 s  SC-1 - deter...
                                     14.3 s  kill at ever...
                                     14.2 s  idle TUI with...
                                     14.0 s  Enter steers...
```

## The finding

**The cost is not spread across the suite. It is 240 tests that wait on real time** — a turn
completing, an animation, a debounce, a retry, a frame. 79% of the suite's time is in tests that
would be instant if the clock were theirs rather than the machine's.

This also refutes the earlier assumption that the slow half is "the permissions/daemon e2e". Those
are real but small: 60 s and 101 s. The weight is in the TUI (44%) and in `packages/eight` (21%).

## Scope

**In scope:** two lanes, a manifest, CI wired to them, and a budget that stops the fast lane
silently growing.

**Out of scope (a follow-up, not this plan):** making the TUI's timing injectable so the slow lane
shrinks instead of merely being separated. That is a real refactor of the TUI's timing, and it
should be done file by file with the benefit of the lanes already in place.

## Approach

### 1. A manifest, not a code churn — `test-lanes.json`

```json
{ "slow": ["apps/tui/src/__tests__/flicker.test.ts", "..."] }
```

One file listing the slow test files. Chosen over moving files to `*.slow.test.ts` because moving
~240 files is a huge diff for no gain, and over a directory convention because the slow tests are
scattered across `apps/tui`, `packages/eight` and `packages/daemon`.

### 2. One runner, two lanes — `bin/fast-tests.sh`

Already exists (the fast half, 181 s). It changes to read the manifest instead of a hardcoded
package list:

```
bin/fast-tests.sh          the fast lane: every test file not in the manifest
bin/fast-tests.sh --slow   the slow lane: the manifest
bin/fast-tests.sh --all    everything
```

### 3. CI: the fast lane is the required check, the slow lane keeps full coverage

- the **fast lane** runs on every PR and is a required status check;
- the **slow lane** runs on every push to `main` and on a nightly schedule — not on every PR,
  because its purpose is coverage, not gating;
- neither lane is ever *skipped* — only scheduled differently. No test is dropped.

### 4. A budget, so the fast lane cannot quietly grow

The fast lane step fails if it exceeds **300 s** on Linux CI. A lane that is fast because it is
small is a promise; a budget makes it one.

## Files to change

| file | change |
|---|---|
| `test-lanes.json` | **new** — the slow manifest, seeded from the measurement above |
| `bin/fast-tests.sh` | read the manifest; add the budget check |
| `.github/workflows/ci.yml` | split the suite step into the two lanes; the fast lane becomes required |
| `scripts/test-lanes.test.ts` | **new** — the manifest is validated (see below) |
| `docs/fast-suite.md` | **new** — this plan and the numbers |

## Test strategy

The manifest is code, so it gets tested:

1. **Partition** — every test file in the repo is in exactly one lane. A file in neither, or in
   both, fails the test. This is what stops the manifest rotting: a new test file that nobody
   classified is a failure, not a silent omission.
2. **Existence** — every path in the manifest exists.
3. **Honesty** — a file listed as slow must have taken over 1 second in the last measured run. A
   file that got faster is promoted back to the fast lane. (Seed the expected durations from the
   CI measurement so the check starts from facts.)
4. **The runner** — `--fast` and `--slow` together must select every test file exactly once.

## Success criteria — the numbers

| | |
|---|---|
| fast lane, Linux CI | **≤ 180 s** (the current 8-package subset is already 181 s) |
| fast lane, this Windows box | **≤ 300 s** (measured: 323 s for the subset, so the manifest must do better than the package split) |
| whole suite | still runs; **no test is dropped or skipped** |
| the manifest | validated by a test, so it cannot rot |

## Risks

- **A slow test stays in the fast lane.** Mitigated by the budget: the lane's cost is measured,
  so a regression shows up as a number, not a surprise.
- **The manifest rots.** Mitigated by the partition test: an unclassified file fails.
- **The slow lane stops running on PRs and something breaks unnoticed.** Mitigated by running it
  on `main` and nightly, and by the fast lane still covering the same files' package.
- **The budget is wrong.** It is a number in one file; the first month will show whether 300 s
  is the right ceiling, and that is a one-line change.

## Why this is the work, and not something else

For a coding agent the feedback loop **is** the product. 8gent starts in 0.72–0.80 s, at parity
with pi — and then takes 25 minutes in CI and 44 minutes locally to say whether it broke. The
speed is spent where nobody can use it. Splitting the suite by cost is the smallest change that
moves that number, and it needs no decision from anyone.
