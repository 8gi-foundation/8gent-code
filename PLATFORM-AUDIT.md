# Platform audit of 8gent-code

What a platform engineer would ask before adding anything: what is in here, what is
actually used, and what does it cost the person using it.

**Measured 2026-11-28** on the org clone at `e55b4d80` (`8gi-foundation/8gent-code`).

## The estate, measured

| | |
|---|---|
| packages | 88 |
| apps | 11 |
| source files | 2,015 |
| source lines | **518,686** |
| runtime dependencies | **4** |

The dependency count is the headline: **four**. The agent talks to models over HTTP, renders
a TUI, and reads files. Everything else it could have pulled in — a framework, a state manager,
a terminal library — it did not. That is the single best thing about the codebase and it should
be protected deliberately, because it is easy to spend.

The line count is the other half of the story: **half a million lines** across 88 packages.
Both facts are true, and the tension between them is the work.

## Where the mass is

| package | lines | share |
|---|---|---|
| eight | 92,627 | 18% |
| permissions | 61,388 | 12% |
| daemon | 42,818 | 8% |
| tools | 30,995 | 6% |
| ai | 25,503 | 5% |
| memory | 16,665 | 3% |
| decide | 15,579 | 3% |
| providers | 13,565 | 3% |
| table | 13,472 | 3% |
| orchestration | 12,765 | 2% |

The top four are **45% of the code**. `eight` alone is bigger than the other 87 combined by a
wide margin — it is the core, and it is where every change is riskiest.

## Cut candidates: packages nothing outside themselves imports

A package nothing imports is not a feature, it is a maintenance cost. Measured by inbound
`packages/<name>/` references from outside the package:

`8dk`, `8llm`, `audit`, `board-plane`, `channels`, `control-plane`, `dreams`, `executor`,
`film-craft`, `g8way`, `gamedev`, `harness-cli`, `i18n`, `infinite`, `lsp`, `node-compat` — and
more below the cut.

**This is a candidate list, not a verdict.** A package can be reached by a dynamic import, a
registry entry, a `bin/` entry point or a test-only path, and none of those show up as an
inbound `packages/<name>/` reference. Each one needs a human check before it is deleted. The
measurement says where to *look*; it does not say what to cut.

## The measured experience

| what | cost |
|---|---|
| `8gent --version` (warm) | **0.72–0.80 s** |
| `pi --version` (warm) | 0.76–0.84 s |
| `8gent doctor` | ~1.8 s |
| `gp --doctor` | 18 s (was 48 s) |
| the local test suite | **~43.7 min** (Linux CI ~25 min) |

The agent itself is **fast** — at parity with pi, which is the reference implementation. A
person can start it faster than they can start `git`.

## The finding that matters most

**The feedback loop is 43.7 minutes.** The binary starts in under a second, but the cycle
"change something, find out whether it broke" is nearly three quarters of an hour on this
machine and 25 minutes in Linux CI.

For a coding agent, **the feedback loop is the product**. An agent that starts in 0.8 s and
tells you in 44 minutes whether you broke something has spent its speed where nobody can use
it. A person asking "is this good enough for Kelsey and Mario" is not asking for more
packages; both of them would ask *how long until I know*.

So the next improvement is not a feature. It is the loop:

1. **Split the suite by cost.** Unit and fast-integration in seconds; the slow e2e
   (permissions, daemon, computer-use) on a schedule or in CI only. The fast half runs on
   every save; the slow half runs when it can.
2. **Put the fast half on the golden path.** `gp` should be able to answer "did I break
   something?" in under a minute, the way `gp --doctor` answers "is it live?" in 18 s.
3. **Measure it.** The number is the deliverable: from 43.7 minutes to something a person
   will actually wait for.

## What I would say no to

No new packages while the suite takes 44 minutes. No second orchestration framework. No
plugin system. No custom protocol — OSC 7577 and OSC 7501 are the standards, and they are
adopted. No Lua reaction layer in the terminal until someone needs it. No Odin port.

Each of those is a thing to maintain, and the estate already has 88 packages and half a
million lines. **The next win is subtraction, not addition.**
