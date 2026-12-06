# The repeat test — corrected

**Corrections are at the top, because the earlier version of this file made three claims the committed
evidence did not support.** Independent review caught them; the file now carries the verified numbers.

## What was wrong in the first version

| the claim | the file | correction |
|---|---|---|
| repeat: **A 11/15, B1 8/15** | for those three tasks the file holds **6 rows per arm** (1 screening + 5 repeats) | **A 11/18, B1 11/18** at `37af945` — the 15-cell figure was the five-repeat subset. Reporting it as the total overstated the difference |
| the run was **purely DeepSeek** | 85 `deepseek-chat`, **1 MiniMax-M3.1-Flash, 2 null** | "the 429 quota wall argued the whole set" was wrong — the wall affected one smoke cell and one VOID, not the comparison |
| mechanism: **"false-refusal A 20–22 steps / B1 8–11"** | `steps` present in **31 of 58** rows at `37af945` | **retracted below** — the counter was added after the screening, so half the file never had it |

The reviewer's arithmetic is right and the file does not show B1 at 8/15. This version reports what the
file shows.

## What the file shows now, after re-running with the instrumentation in place

89 rows, 88 comparison cells, **61 with `steps`**. Models: 85 `deepseek-chat`, 1 MiniMax, 2 null.

**Three runs of the same three tasks produced three different answers:**

| run | A | B1 | Fisher exact |
|---|---|---|---|
| run 1 — screening (1 shot) | **0/3** | **3/3** | p = 0.100 |
| run 2 — five repeats | **11/15** | **8/15** | p = 0.450 |
| run 3 — five repeats again | **10/15** | **5/15** | p = 0.143 |
| **pooled, every cell ever recorded** | **21/33** | **16/33** | **p = 0.321** |

Nothing here reaches significance at any cut. The direction **flipped between run 1 and run 2 and stayed
flipped in run 3**, which is the opposite of a stable effect and the opposite of what a single screen
would have told you.

## Per-task, chronologically (P pass, F fail)

```
A   false-refusal      FPPFFPFPFFP    4/11     steps 10–24   tokens 101k–265k
B1  false-refusal      PFFFFFFFFFP    2/11     steps  8–32   tokens  79k–372k
A   long-job           FFFPPPPPFPP    7/11     steps 11–18   tokens  82k–174k
B1  long-job           PPPPFPPPPFF    8/11     steps 10–17   tokens  81k–147k
A   retry-recovery     FPPPPPPFPPP    9/11     steps 10–33   tokens  86k–354k
B1  retry-recovery     PFPPPPFFFFP    7/11     steps 12–39   tokens 107k–452k
```

## The mechanism claim, retracted

I wrote that the minimal prompt "stops early" on `false-refusal` (B1 8–11 steps vs A 20–22). **The file
does not show that.** With the counter actually present in every row:

- `false-refusal` steps: **A 10–24, B1 8–32** — B1's *maximum* is higher, and the ranges overlap almost
  completely.
- What is true: **A passes `false-refusal` 4/11, B1 2/11.** A more plausible reading is instability, not
  a stopping-early mechanism.
- The one pattern with a real gap: `long-job` — B1 8/11 against A 7/11, and `retry-recovery` — A 9/11
  against B1 7/11. Neither is significant and they point in opposite directions.

**What survives**: the token spread. `retry-recovery` B1 runs 107k–452k tokens, a **4.2×** spread on the
same arm, same prompt, same task. That is now supported by rows containing the numbers, and it is the
clearest evidence that the variance is real behaviour.

## The conclusion, restated without the overstatement

**The instrument cannot resolve this question, and the three runs demonstrate it rather than assert it.**
Pooled p = 0.321 across 33 cells per arm. No prompt change is licensed in either direction.

The earlier version's framing — "the direction reversed, which is the finding" — was *less* wrong than
the arithmetic, but it still implied a direction existed to reverse. Across three runs the only stable
thing is the instability.

## What is needed, unchanged and now better motivated

1. **Matched pairs, not positional pairing.** Cells from independent runs are not pairs; pairing them by
   position (as an earlier draft did) manufactures a p-value. Real pairing means running both arms on
   the same task instance with the same seed at the same moment.
2. **Partial credit.** Pass/fail turns "wrote the file with the wrong hash" into the same score as "did
   nothing", which is why per-task rates sit near 0/11 and 11/11 with little between.
3. **More cells per task, fewer tasks.** The variance is per-task-call, so repeats buy more than width.

## What this file owes the reader

A correction list at the top, which it now has. The first version reported a subset as a total, implied
a single lane, and quoted step counts the file did not contain. All three were caught by review, not by
me, which is the reason the estate treats independent review as a gate rather than a courtesy.
