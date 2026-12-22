#!/usr/bin/env python3
"""Which rows carry instrumentation, and which are the non-DeepSeek cells the reviewer flagged."""
import json
from collections import defaultdict

F = "/mnt/c/Users/Artale/Projects/cli-agent-comparison/ops/resume/8gent/freehand-bench/results.jsonl"
rows = [json.loads(l) for l in open(F) if l.strip()]

per = defaultdict(lambda: {"rows": 0, "steps": 0, "tokens": 0})
for r in rows:
    a = r.get("arm")
    per[a]["rows"] += 1
    if "steps" in r:
        per[a]["steps"] += 1
    if isinstance(r.get("tokens"), int):
        per[a]["tokens"] += 1

print("  arm      rows  with-steps  with-int-tokens")
for a, v in per.items():
    print("  %-8s %-5d %-11d %d" % (a, v["rows"], v["steps"], v["tokens"]))

print()
print("  the rows that are not deepseek-chat:")
for r in rows:
    m = r.get("model")
    if m != "deepseek-chat":
        print("   ", json.dumps(r))
