# The estate's milestones

Measured 2026-11-24 from the trackers themselves. A milestone is a
property of a tracker, and a tracker can lose one - the eight milestones
on GitHub were there when #23 measured them on 2026-10-01 and are not
there now, which is why this file exists at all. The roadmap is written
down; the trackers are read with it.

## The forge - `git.8gi.org`

**Two milestones, both on `8gi-foundation/8gi-ops`.** Every other
estate repository on the forge - 44 in all - has none. Measured with
`GET /api/v1/repos/<owner>/<repo>/milestones?state=all` over all 44.

### #1 Moonshot: Eight System One

*state open* - created 2026-09-28, no due date. 1 issue, 1 open.

> 8gent's own local decision engine: typed yes/no, choice and score answers with calibrated probabilities, running on any hardware. M1 through M6 are in the PRD issue.

The issues the milestone holds today, read from the tracker:

- **#14** (open) Moonshot PRD: Eight System One - 8gent's own local decision engine

**M2's number, measured on 17 November 2026.** The corpus the measurement needed did not exist: `records/conversations.jsonl` was empty, and the sessions on this box are the harness's own test runs. It exists now - `bun scripts/build-corpus.ts` reads the seat's own sessions and cuts each one at the compaction threshold, keeping the long threads and the short ones, because a corpus with one kind cannot say which threshold is right. 29 long histories (24,507-24,923 tokens) and 64 short ones. It is the seat's private material, so the file is ignored and untracked, and only the builder lands.

The judge answers too, through the local llama.cpp path: a model in `~/.8gent/models/decide`, which is a symlink to the local model. Both the 1B and the 8B teacher are here now - the 8B's sha256 matches its pin.

`bun scripts/measure-corpus-savings.ts` - at a stated threshold of **0.9** the compaction is skipped for every long history measured, and **124,361 tokens are avoided over five histories: 24,872 a session**. At 0.5 and at 0.7 the answer is zero tokens skipped.

**The threshold cannot be fitted this way, and now it is known why.** The 8B teacher grades where the 1B could not: its probability spans 0.2552-0.3974 over the histories that fill the window, and 0.2505-0.3590 over the ones that do not - the two overlap. The fitter's label is the length; the judge's question is whether the work is worth summarising; and those are not the same question. A history that does not fill the window is still real work, so the judge says it is worth summarising, and a history that does fill it may be all recent work, so the judge says the same. The corpus now holds both kinds - 52 histories under the threshold, joined at 60% of the window, against 40 over - and it still cannot be fitted, because the label is a proxy for the question rather than the question's own answer. That is a finding about the fitter's premise, not a number to write.

**And the proxy is now refused rather than fitted** (measured 24 November 2026, `example-owner/8gent-code` PR #92). The corpus records the label's provenance - a judgement about the work, `worthSummarising`, and who made it, or the harness's own rule, `overThreshold`, which stays as the population's marker. The fitter refuses a corpus whose label is not a judgement and writes no line, and a CI check refuses a published threshold that names no judgement. What remains is the judgement itself, and it is the Chair's to make: the histories are built, the judge scores them, the labels are written by whoever reads the work, and the fit runs on those labels. Only the labels are missing now, not the place they go.

**M4's state, measured 24 November 2026** (PR #95). The distilled micro model ships as an ONNX file - `sigmoid(MatMul(x, W) + b)`, 1,192 bytes - beside a manifest carrying the file's sha256 and byte size, the format, the pinned backend and execution provider, the prompt template and the answer token. The export refuses to write a file that does not reproduce the artefact's own measurement (0.6813616071428571 against 0.6813616071428571), and a CI check recomputes the sha256 of the file each manifest names.

The student M4 asks for is not there yet, and the measurement says why: a neural student over the estate's judge set reaches 0.5606 on the held-out rows where the token bag reaches 0.6814 and the teacher 0.7554 - about 17,000 parameters on 119 tune rows, against the bag's 260. Capacity is not what is missing; the corpus is. The 8B teacher is labelling the estate's 256 asserted risky commands together with the seat's own 2,993 shell commands, which is the first time the 8B has been run over that risky class at all.

### #2 Enforced execution boundaries

*state closed* - created 2026-10-01, no due date. 4 issues, 0 open. Closed on 16 November 2026 with all four issues closed: #11, #12, #15, #16.

> Controls in 8gent that exist, are correctly implemented, and are not enforced on
> the path they exist to protect.
> 
> Every issue here shares one failure mode: a mechanism is present and correct in
> isolation, and the decision point never consults it. Not a missing feature - a
> disconnected one.
> 
> #11  RSI loop executes model-written code with the full parent environment, and
>      with no boundary at all. Env leak and fail-closed gate.
> #12  The sandbox cannot host the autoresearch benchmarks - mount scope, image
>      pin, env-via-argv. All three now measured with the daemon up.
> #15  checkHostCliAvailability() proves a path resolves, never that a process
>      starts, so a broken host binary reports available.
> #16  verifyPolicies() is the sole reader of the integrity warning, and
>      evaluatePolicy() - which gates host-CLI delegation - never calls it.
> 
> Deliberately NOT here:
> 
> #13  @8gi-foundation/8gent-code 0.17.0 never publishes dist/tui.js. An ordinary
>      shipping defect, not a disconnected control. Left standalone.
> 
> Correction already posted on #13 and #16 - both were filed wrong first and
> corrected in place rather than quietly swapped.
> 
> Branches on example-owner/8gent-code, all authored by the reporter, none merged:
> 
>   fix/grader-child-env             9ed6781c   #11
>   fix/grader-fail-closed           8fdd980a   #11
>   fix/host-cli-availability-probe  f50093cb   #15
> 
> #16 has no branch: the fix is a policy decision, not a patch, and the call site
> is shared with the agent path.
> 
> All five original issues were filed milestone-free. Grouping them here is what
> makes the shared failure mode visible - individually each reads as an isolated bug.

The issues the milestone holds today, read from the tracker:

- **#11** (closed) security: the RSI loop executes model-written code with the full parent environment, and with no boundary at all
- **#12** (closed) sandbox: the boundary cannot host the autoresearch benchmarks (mount, image pin, and argv secrets)
- **#15** (closed) host-CLI: checkHostCliAvailability() reports a broken binary as available - the gate cannot see a non-functional host CLI
- **#16** (closed) policy: integrity check is computed and exposed but never enforced by evaluatePolicy() - a tampered policy file does not stop host-CLI delegation

### The milestone's own counters are stale

Forgejo does not move a milestone's `open_issues` / `closed_issues` counters
when an issue under it is closed. On 15 November 2026 the "Enforced execution
boundaries" milestone still reported **4 open, 0 closed** while all four of
its issues were closed.

So the counts in this file are counted from the issues, and the counters are
not quoted. A record that quotes a number the tracker has stopped updating is
a record that is wrong, and it is wrong in the direction that looks best.

## GitHub - `8gi-foundation/8gent-code`

**Measured today: zero milestones, and no issue carries one.** The
milestone list is empty, and of the 200 issues read, none has a
milestone. The EPIC issues `#2699`, `#2700` and `#2701` are `Not Found`.

They were not always gone. Issue **#23** on the forge measured the
GitHub roadmap and recorded it, on 2026-10-01:

```
GITHUB 8gi-foundation/8gent-code   8 milestones, 14 open EPICs
  #5  Phase 1: Foundation  (Q3-Q4 2026)   6 open   <- current
  #6  Phase 2: Traction    (Q1-Q2 2027)   4 open
  #7  Phase 3: Scale       (Q3-Q4 2027)   3 open
  #8  Phase 4: Dominance   (H1 2028)      1 open
  #1-4  v0.2.0 / v0.3.0 / v0.4.0 / v1.0.0  0 open - historic

FORGE 8gi-ops                       2 milestones  (Enforced execution boundaries, Moonshot)
FORGE 8gent-code, 8gi-governance    0 milestones
```

So the estate's product roadmap - four phases running to 2028, plus
four release milestones - is no longer on GitHub. The record of it is
the body of #23 and the table above; the live tracker is gone.

## The two trackers do not hold the same thing

The forge's milestones are **execution** work - controls that exist and
are not enforced on the path they exist to protect, and the local
decision engine. GitHub's were **product** phases. The forge has no
milestone for a product phase and GitHub has none for an execution
finding, so neither is a complete picture of the estate's work.

## Reading it again

```
# the forge's two, and the issues under them
curl -s -H "Authorization: token $TOKEN" \
  https://git.8gi.org/api/v1/repos/8gi-foundation/8gi-ops/milestones?state=all

# every estate repository on the forge
curl -s -H "Authorization: token $TOKEN" \
  "https://git.8gi.org/api/v1/repos/search?limit=100"

# GitHub's, which is an empty list today
curl -s -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/8gi-foundation/8gent-code/milestones?state=all
```

## What this file is not

It is not the tracker. An issue closed on the forge is closed on the
forge; this file says what the milestones are and which issues they
held on 14 November 2026, and a milestone that gains an issue is not
written back. It is a **record of a reading**, and the reading has a
date and the commands that produced it - which is the whole of what a
claim in this estate is allowed to be.
