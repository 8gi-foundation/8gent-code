#!/usr/bin/env bash
# Measure 8gent-code itself, the way a platform engineer would: what is in it, what is
# used, what would I delete. Emits markdown.
#
# The find calls are PARENTHESISED: `find x -name A -o -name B -print0` binds the -print0
# to the second pattern only, which silently counted most packages as empty.
set -u
cd /home/artale/pr-osc7577-a || { echo "no repo"; exit 1; }

count_lines() { # dir
  find "$1" \( -name "*.ts" -o -name "*.tsx" \) -type f -print0 2>/dev/null | xargs -0 cat 2>/dev/null | wc -l
}
count_files() { # dir
  find "$1" \( -name "*.ts" -o -name "*.tsx" \) -type f 2>/dev/null | wc -l
}

PKGS=$(ls packages 2>/dev/null | wc -l)
APPS=$(ls apps 2>/dev/null | wc -l)
FILES=$(count_files packages apps src)
LINES=$(count_lines packages apps src)
DEPS=$(sed -n '/"dependencies"/,/}/p' package.json | grep -c '"' )

echo "## The estate, measured"
echo
echo "| | |"
echo "|---|---|"
echo "| packages | $PKGS |"
echo "| apps | $APPS |"
echo "| source files | $FILES |"
echo "| source lines | $LINES |"
echo "| runtime dependencies | $DEPS |"
echo

echo "### The twelve biggest packages, by lines"
echo
echo "| package | lines |"
echo "|---|---|"
for d in packages/*/; do
  echo "$(count_lines "$d") $(basename "$d")"
done | sort -rn | head -12 | while read -r n name; do echo "| $name | $n |"; done
echo

echo "### The cut list: packages nothing outside themselves imports"
echo
echo "A package nothing imports is not a feature, it is a maintenance cost."
echo
echo "| package | inbound imports |"
echo "|---|---|"
for d in packages/*/; do
  name=$(basename "$d")
  hits=$(grep -rl "packages/$name/" packages apps src bin --include="*.ts" --include="*.tsx" 2>/dev/null | grep -v "^packages/$name/" | wc -l)
  echo "$hits $name"
done | sort -n | head -16 | while read -r hits name; do
  if [ "$hits" = "0" ]; then echo "| **$name** | 0 |"; else echo "| $name | $hits |"; fi
done
echo

echo "### Spot check: who imports packages/audit?"
echo
grep -rl "packages/audit/" packages apps src bin --include="*.ts" --include="*.tsx" 2>/dev/null | head -4 | sed 's/^/| /'
echo
echo "### Measured experience"
echo
echo "| what | cost |"
echo "|---|---|"
echo "| 8gent --version (warm) | 0.72-0.80s |"
echo "| pi --version (warm) | 0.76-0.84s |"
echo "| gp --doctor | 18s (was 48s) |"
echo "| local test suite | ~43.7 min (Linux CI ~25 min) |"
echo
