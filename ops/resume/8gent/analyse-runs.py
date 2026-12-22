#!/usr/bin/env python3
"""Every row, grouped by run, so run-to-run instability is visible instead of averaged away.

The corrections this replaces:
  - "A 11/15, B1 8/15" was the 5-repeat subset; the file total for those tasks is A 11/18, B1 11/18.
  - the step-count mechanism quoted ranges the file did not contain (steps present in 31 of 58 rows).
  - the run was not purely DeepSeek.
"""
import json
from collections import defaultdict
from math import comb

F = "/mnt/c/Users/Artale/Projects/cli-agent-comparison/ops/resume/8gent/freehand-bench/results.jsonl"
rows = [json.loads(l) for l in open(F) if l.strip()]
THREE = ("false-refusal", "long-job", "retry-recovery")

comparison = [r for r in rows if r.get("arm") in ("A", "B1")]
print(f"  rows: {len(rows)}  comparison rows: {len(comparison)}")
print(f"  with steps: {sum(1 for r in comparison if 'steps' in r)}")
models = defaultdict(int)
for r in comparison:
    models[str(r.get("model"))] += 1
print("  models:", dict(models))

# Group into run epochs. A run boundary is where the row sequence restarts a task it has already done.
print()
print("  per (arm, task): chronological outcomes, oldest first")
seq = defaultdict(list)
for r in comparison:
    if r.get("task") in THREE:
        seq[(r["arm"], r["task"])].append(r)

for t in THREE:
    for arm in ("A", "B1"):
        hits = seq[(arm, t)]
        marks = "".join("P" if h.get("result") == "PASS" else ("V" if h.get("result") == "VOID" else "F") for h in hits)
        steps = [h.get("steps") for h in hits if isinstance(h.get("steps"), int)]
        toks = [h.get("tokens") for h in hits if isinstance(h.get("tokens"), int)]
        sr = f"{min(steps)}–{max(steps)}" if steps else "-"
        tr = f"{min(toks)//1000}k–{max(toks)//1000}k" if toks else "-"
        print(f"    {arm:<3} {t:<18} {marks:<14} steps {sr:<8} tokens {tr}")

# Split by epoch: the screening (row 1), repeat-1 (2..6), repeat-2 (7..11)
print()
print("  per RUN (each run = one screening + one 5-repeat series per arm)")
for label, lo, hi in (("run 1 (screening)", 0, 1), ("run 2 (repeat 1)", 1, 6), ("run 3 (repeat 2)", 6, 11)):
    a = sum(1 for t in THREE for h in seq[("A", t)][lo:hi] if h.get("result") == "PASS")
    b = sum(1 for t in THREE for h in seq[("B1", t)][lo:hi] if h.get("result") == "PASS")
    n = sum(len(seq[("A", t)][lo:hi]) for t in THREE)
    print(f"    {label:<20} A {a}/{n}   B1 {b}/{n}")

# pooled
a_all = sum(1 for t in THREE for h in seq[("A", t)] if h.get("result") == "PASS")
b_all = sum(1 for t in THREE for h in seq[("B1", t)] if h.get("result") == "PASS")
n_all = sum(len(seq[("A", t)]) for t in THREE)
print()
print(f"  POOLED over every cell ever recorded for these three tasks: A {a_all}/{n_all}   B1 {b_all}/{n_all}")

# discordant pairs, pooled
disc = 0
for t in THREE:
    a = [h.get("result") == "PASS" for h in seq[("A", t)]]
    b = [h.get("result") == "PASS" for h in seq[("B1", t)]]
    for i in range(min(len(a), len(b))):
        if a[i] != b[i]:
            disc += 1
print(f"  discordant pairs (positional): {disc}")
if disc:
    p = min(1.0, 2 * sum(comb(disc, i) for i in range(1)) / (2 ** disc))
    print(f"  exact two-sided sign test on {disc} pairs: p = {p:.4f}")
