#!/usr/bin/env bash
# Verify the reviewer's arithmetic against the committed file instead of re-asserting mine.
set -u
F=/mnt/c/Users/Artale/Projects/cli-agent-comparison/ops/resume/8gent/freehand-bench/results.jsonl
echo "  file rows: $(wc -l < "$F")"
echo

python3 - <<'PY'
import json
from collections import Counter, defaultdict
F = "/mnt/c/Users/Artale/Projects/cli-agent-comparison/ops/resume/8gent/freehand-bench/results.jsonl"
rows = []
for line in open(F):
    line = line.strip()
    if not line:
        continue
    try:
        rows.append(json.loads(line))
    except Exception:
        pass

print(f"  parsed rows: {len(rows)}")
print("  models:", dict(Counter(str(r.get('model')) for r in rows)))
print("  arms:  ", dict(Counter(r.get('arm') for r in rows)))
print(f"  rows carrying 'steps': {sum(1 for r in rows if 'steps' in r)}")
print()

THREE = ("false-refusal", "long-job", "retry-recovery")
print("  per (arm, task) row counts and pass counts over ALL rows:")
tot = defaultdict(lambda: [0, 0])
for t in THREE:
    for arm in ("A", "B1"):
        hits = [r for r in rows if r.get("arm") == arm and r.get("task") == t]
        passes = sum(1 for r in hits if r.get("result") == "PASS")
        print(f"    {arm:<3} {t:<18} rows={len(hits):<2} pass={passes}/{len(hits)}")
        tot[arm][0] += passes
        tot[arm][1] += len(hits)

print()
for arm in ("A", "B1"):
    print(f"  ALL CELLS  {arm:<3} {tot[arm][0]}/{tot[arm][1]}")

# the 5-repeat subset the report actually used: drop the first row per (arm, task)
print()
print("  repeat-only subset (last 5 per arm/task):")
sub = defaultdict(lambda: [0, 0])
for t in THREE:
    for arm in ("A", "B1"):
        hits = [r for r in rows if r.get("arm") == arm and r.get("task") == t][-5:]
        passes = sum(1 for r in hits if r.get("result") == "PASS")
        sub[arm][0] += passes
        sub[arm][1] += len(hits)
for arm in ("A", "B1"):
    print(f"    {arm:<3} {sub[arm][0]}/{sub[arm][1]}")
PY
