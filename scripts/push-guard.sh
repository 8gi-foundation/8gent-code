#!/usr/bin/env bash
# push-guard - refuse a push whose diff against the base deletes anything.
#
# Why this exists: a branch that predates a colleague's merged pull request looks
# like a clean addition in its own diff. The reversion only shows in a two-dot
# diff against the base tip, which is what a pull request displays. That is how
# 118 lines of an already-merged file were nearly deleted by a pull request
# titled "one resolver for the wire shape".
#
# Usage:  scripts/push-guard.sh [base] [head]
#   base   what to compare against; default $PUSH_GUARD_BASE, else origin/main.
#          A "<remote>/<branch>" base is fetched first, so the check is against
#          the tip as it is now and not against a stale local copy.
#   head   what is being pushed; default HEAD.
#
# Exit: 0 nothing is deleted, 1 something is, 2 the comparison could not be made.
#
# Deliberate deletions: a repository does sometimes need to delete a file. Set
# PUSH_GUARD_ALLOW_DELETIONS=1 and the guard says so out loud and allows it. It
# never allows a deletion silently.
set -euo pipefail

base="${1:-${PUSH_GUARD_BASE:-origin/main}}"
head="${2:-HEAD}"

base_sha=""
if [ "$base" != "${base#*/}" ]; then
  remote="${base%%/*}"
  branch="${base#*/}"
  if git remote get-url "$remote" >/dev/null 2>&1; then
    if git fetch --quiet --no-tags "$remote" "$branch" 2>/dev/null; then
      base_sha="$(git rev-parse --verify --quiet FETCH_HEAD || true)"
    else
      echo "push-guard: cannot fetch $base - no such remote or branch" >&2
      exit 2
    fi
  fi
fi
[ -n "$base_sha" ] || base_sha="$(git rev-parse --verify --quiet "$base" || true)"
[ -n "$base_sha" ] || { echo "push-guard: cannot resolve base '$base'" >&2; exit 2; }
head_sha="$(git rev-parse --verify --quiet "$head" || true)"
[ -n "$head_sha" ] || { echo "push-guard: cannot resolve head '$head'" >&2; exit 2; }

deleted="$(git diff --name-status "$base_sha" "$head_sha" -- | awk -F'\t' '$1=="D"{print $2}')"
count=0
[ -z "$deleted" ] || count="$(printf '%s\n' "$deleted" | wc -l | tr -d ' ')"

if [ "$count" -eq 0 ]; then
  echo "push-guard: ok - $head_sha vs $base_sha deletes nothing"
  exit 0
fi

echo "push-guard: REFUSED - $count path(s) that exist on the base would be deleted:" >&2
printf '%s\n' "$deleted" | sed 's/^/  D  /' >&2
if [ "${PUSH_GUARD_ALLOW_DELETIONS:-}" = "1" ]; then
  echo "push-guard: OVERRIDDEN by PUSH_GUARD_ALLOW_DELETIONS=1 - $count deletion(s) allowed by request" >&2
  exit 0
fi
echo "push-guard: rebase onto the base, or push a branch that contains it." >&2
exit 1
