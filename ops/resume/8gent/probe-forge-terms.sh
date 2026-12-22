#!/usr/bin/env bash
# Confirm the licence terms from the files, and what a verifiable install would look like.
set -u

echo "=== LICENSE-APACHE (first line):"
curl -sS --max-time 20 https://raw.githubusercontent.com/0xtlt/forge/main/LICENSE-APACHE 2>/dev/null | head -2 | sed 's/^/  /'
echo "=== LICENSE-MIT (first 2 lines):"
curl -sS --max-time 20 https://raw.githubusercontent.com/0xtlt/forge/main/LICENSE-MIT 2>/dev/null | head -3 | sed 's/^/  /'
echo "=== which one does Cargo.toml declare?"
curl -sS --max-time 20 https://raw.githubusercontent.com/0xtlt/forge/main/Cargo.toml 2>/dev/null \
	| grep -iE "^(license|version|rust-version|edition)" | head -6 | sed 's/^/  /'

echo
echo "=== SHA256SUMS.txt from the v0.1.3 release (the thing that makes an install verifiable):"
curl -sSL --max-time 25 https://github.com/0xtlt/forge/releases/download/v0.1.3/SHA256SUMS.txt 2>/dev/null | head -6 | sed 's/^/  /'

echo
echo "=== is a signature present, or only checksums?"
for f in SHA256SUMS.txt.sig SHA256SUMS.txt.asc manifest.json; do
	code=$(curl -sSL -o /dev/null -w '%{http_code}' --max-time 20 \
		"https://github.com/0xtlt/forge/releases/download/v0.1.3/$f" 2>/dev/null)
	printf "  %-20s HTTP %s\n" "$f" "$code"
done

echo
echo "=== open issues: what are the first few about? (3-week-old repo, 85 open)"
curl -sS --max-time 25 -H "Accept: application/vnd.github+json" \
	"https://api.github.com/repos/0xtlt/forge/issues?state=open&per_page=8&sort=created&direction=desc" 2>/dev/null \
	| python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    for i in d[:8]:
        if 'pull_request' in i: continue
        print(f\"  #{i['number']:<4} {i['title'][:74]}\")
except Exception as e:
    print('  unreadable:', e)
"
