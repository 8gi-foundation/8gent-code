# The repeat test falsified the screening result

Run immediately after `RESULTS-A-vs-B1.md`, on the same three tasks where the arms disagreed, five
repeats each, both arms, same lane and caps. 30 cells.

## The result

| task | screening (1 shot) | repeat (5 shots) | A steps | B1 steps |
|---|---|---|---|---|
| false-refusal | A **FAIL** / B1 **PASS** | **A 3/5 / B1 0/5** | 95 | 74 |
| long-job | A **FAIL** / B1 **PASS** | A 3/5 / B1 **4/5** | 70 | 73 |
| retry-recovery | A **FAIL** / B1 **PASS** | **A 5/5 / B1 4/5** | 86 | 104 |
| **total** | **A 7/10 · B1 10/10** | **A 11/15 · B1 8/15** | | |

**The direction reversed.** On the three tasks where the minimal prompt won, the shipped prompt now
wins overall — and on `false-refusal`, the biggest B1 win in the screening, B1 went to **0/5** while A
went to 3/5.

Exact two-sided p on the repeat: **0.250**, the same non-significance as before, now pointing the other
way. Both runs produced 3 disagreements. **Two runs, opposite directions, identical statistical weight.**

## What this establishes, and it is not about prompts

**The benchmark measures run-to-run variance more than it measures the prompt.** Per-task pass rates
swing between 0 and 5 out of 5 for the same arm on the same task with the same seed and the same
prompt. A single-shot 10-task screen is therefore dominated by flakiness: it reports whichever arm got
lucky on three tasks.

That is the honest finding, and it invalidates the screening result rather than the other way round.
Anyone reading `RESULTS-A-vs-B1.md` alone would have concluded the minimal prompt helps by 3 tasks. That
conclusion was wrong, and it was wrong in the direction that a repeat caught and a bigger task set
would have averaged away.

**Neither change to the shipped prompt is licensed** — not the removal on the screening evidence, and
not the retention on this evidence. The prompt question has not been answered; it has been shown to be
unanswerable with this instrument.

## Why the variance is this large, and it is measurable

Steps tell the story:

- `false-refusal` A: 20–22 steps and passes; B1: 8–11 steps and fails. **The minimal prompt stops early
  on this task** — it treats a `.tmp` sweep as done and does not check. That is a plausible mechanism,
  not noise, and it is the kind of thing a bigger set would have hidden.
- `retry-recovery` B1: one run took **39 steps and 452k tokens** and still passed; another took 12 steps
  and 108k. Same arm, same prompt, 3.7× spread in work.
- Denials appeared once (B1, two runs) — the permission ladder is still occasionally in the path.

So the variance is real behaviour, not measurement error: **the model sometimes does the task and
sometimes does something adjacent.** With a ceiling of 5 samples per task, no arm difference survives it.

## What would actually be needed

| approach | cells | what it fixes |
|---|---|---|
| 5 repeats × 10 tasks × 2 arms | 100 | gives each task a rate instead of a coin flip |
| 20 repeats × 3 tasks × 2 arms | 120 | tight intervals on the tasks that vary most |
| a verifier with partial credit | — | turns "0/5" into "wrote the file but wrong hash", which is where the mechanism lives |

The third is the one worth building first: every task here is pass/fail, so a task where the agent did
80% of the work scores identically to one where it did nothing. That is why the rates are 0/5 and 5/5
with nothing in between.

## The process note, which is the durable part

The pre-registration said 10 tasks detects a sweep and p=0.25 is not a result. It was right, and the
run still produced a direction that **looked** like a finding and read like one in a summary table. The
repeat cost about ten minutes and prevented a prompt change from shipping on noise.

That is the value of the cheaper test first: not that it finds the truth, but that it stops a
plausible-looking number from becoming a decision.
