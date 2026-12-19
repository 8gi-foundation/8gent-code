#!/usr/bin/env bash
# The assessment said "untestable until a named licence and a pinned commit exist". Both are answerable
# from the repo's own metadata, without installing anything.
set -u
OUT=/home/artale/.8gent/forge-meta.json

echo "=== repository metadata (GitHub API):"
code=$(curl -sS -o "$OUT" -w '%{http_code}' --max-time 25 \
	-H "Accept: application/vnd.github+json" https://api.github.com/repos/0xtlt/forge 2>/dev/null)
echo "  HTTP $code"
python3 - <<'PY'
import json
try:
    d = json.load(open("/home/artale/.8gent/forge-meta.json"))
except Exception as e:
    print("  unreadable:", e); raise SystemExit
lic = d.get("license") or {}
print(f"  full_name      : {d.get('full_name')}")
print(f"  licence        : {lic.get('spdx_id') or '(none declared)'} — {lic.get('name') or ''}")
print(f"  stars / forks  : {d.get('stargazers_count')} / {d.get('forks_count')}")
print(f"  open issues    : {d.get('open_issues_count')}")
print(f"  size (KB)      : {d.get('size')}")
print(f"  created        : {d.get('created_at')}")
print(f"  last push      : {d.get('pushed_at')}")
print(f"  language       : {d.get('language')}")
print(f"  archived       : {d.get('archived')}")
print(f"  default branch : {d.get('default_branch')}")
print(f"  topics         : {', '.join(d.get('topics') or []) or '(none)'}")
print(f"  homepage       : {d.get('homepage')}")
PY

echo
echo "=== is there a LICENSE file at the root of the default branch?"
for name in LICENSE LICENSE.md LICENSE-MIT LICENSE-APACHE COPYING; do
	code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 \
		"https://raw.githubusercontent.com/0xtlt/forge/main/$name" 2>/dev/null)
	printf "  %-16s HTTP %s\n" "$name" "$code"
done

echo
echo "=== contributors (bus factor):"
code=$(curl -sS -o "$OUT" -w '%{http_code}' --max-time 25 https://api.github.com/repos/0xtlt/forge/contributors 2>/dev/null)
echo "  HTTP $code"
python3 - <<'PY'
import json
try:
    d = json.load(open("/home/artale/.8gent/forge-meta.json"))
    if isinstance(d, list):
        print(f"  contributors: {len(d)}")
        for c in d[:5]:
            print(f"    {c.get('login')}: {c.get('contributions')} commits")
    else:
        print("  ", str(d)[:160])
except Exception as e:
    print("  unreadable:", e)
PY

echo
echo "=== latest release (the pinned commit question):"
code=$(curl -sS -o "$OUT" -w '%{http_code}' --max-time 25 https://api.github.com/repos/0xtlt/forge/releases/latest 2>/dev/null)
python3 - "$code" <<'PY'
import json, sys
code = sys.argv[1]
print(f"  HTTP {code}")
try:
    d = json.load(open("/home/artale/.8gent/forge-meta.json"))
    if "tag_name" in d:
        print(f"  tag    : {d.get('tag_name')}")
        print(f"  at     : {d.get('published_at')}")
        assets = d.get("assets") or []
        print(f"  assets : {len(assets)}")
        for a in assets[:6]:
            print(f"    {a.get('name')}  {a.get('size')} bytes")
    else:
        print("  ", str(d)[:160])
except Exception as e:
    print("  unreadable:", e)
PY
rm -f "$OUT"
