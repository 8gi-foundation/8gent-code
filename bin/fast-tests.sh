#!/usr/bin/env bash
# The fast suite: two lanes, one command.
#
# Measured 2026-11-28 on the Linux CI run 46143927498 (961 test files, 1306 s of test
# time): 101 files took over a second each and held 1239.6 s of it. The rest - the fast
# lane - is about 66 s. test-lanes.json says which files are which, with the measured
# duration of each slow one.
#
#   bin/fast-tests.sh            the fast lane: every test file not in the manifest
#   bin/fast-tests.sh --slow     the slow lane: the manifest
#   bin/fast-tests.sh --all      everything, in one go
#
# The budget: the fast lane is fast because it is small, and a budget keeps it that
# way. Set FAST_LANE_BUDGET_SECONDS to change the ceiling (0 disables it).
#
# Nothing here hides a failure: the exit code is the test runner's, and the summary is
# printed. A fast suite that lies about failures is worse than a slow one.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$ROOT/test-lanes.json"
BUDGET="${FAST_LANE_BUDGET_SECONDS:-300}"
BATCH=100
# The command line limit is 32,767 characters on Windows and 2 MB on Linux.
# One invocation is worth a lot: every bun start re-loads the module graph.
MAX_ARGS="${FAST_LANE_MAX_ARGS:-30000}"

command -v bun >/dev/null || { echo "bun is not on PATH" >&2; exit 2; }
[ -f "$MANIFEST" ] || { echo "no manifest at $MANIFEST" >&2; exit 2; }

# The slow lane, one path per line.
slow_pattern=$(mktemp)
trap 'rm -f "$slow_pattern"' EXIT
python3 - "$MANIFEST" > "$slow_pattern" <<'PY'
import json, sys
for path in json.load(open(sys.argv[1], encoding="utf-8")).get("slow", []):
    print(path)
PY
# Python on Windows writes text-mode stdout, so the list arrives with CRLF while
# `find` emits LF. `grep -qxF` then matches nothing, the slow lane is empty, and
# EVERY file is run as "fast" - the lane silently inverts instead of failing.
sed -i 's/\r$//' "$slow_pattern"

all_tests() { # every test file the suite covers, relative to ROOT
	# NOT `sed "s|^$ROOT/||"`: $ROOT is absolute and on Windows it holds backslashes,
	# which sed reads as back references - it exits with "Invalid back reference", the
	# lane then selects almost nothing, and a run that covers one file still says
	# "the fast lane: 1 test files" and exits 0. Making the paths relative by running
	# find from ROOT cannot fail that way.
	(cd "$ROOT" && find packages apps tests -name "*.test.ts" -type f 2>/dev/null | sort)
}

lane() { # kind: fast|slow
	local kind="$1" list=() file
	while IFS= read -r file; do
		[ -n "$file" ] && list+=("$file")
	done < <(all_tests)
	local selected=() i
	for i in "${!list[@]}"; do
		local f="${list[$i]}"
		if grep -qxF "$f" "$slow_pattern"; then
			[ "$kind" = "slow" ] && selected+=("$f")
		else
			[ "$kind" = "fast" ] && selected+=("$f")
		fi
	done
	printf '%s\n' "${selected[@]}"
}

run_lane() { # kind budget
	local kind="$1" budget="$2" files start end code=0 chunk=()
	local count=0
	mapfile -t files < <(lane "$kind")
	echo "== the $kind lane: ${#files[@]} test files"
	[ "${#files[@]}" -eq 0 ] && { echo "  (nothing to run)"; return 0; }
	start=$(date +%s)
	# ONE invocation, if the command line can carry it: every bun test start re-loads the
	# monorepo's module graph, and nine of them cost 535 s for 129 s of test time.
	# Windows caps a command line at 32,767 characters, so there it is batched.
	local joined=""
	for file in "${files[@]}"; do
		joined="$joined $file"
	done
	if [ ${#joined} -lt "$MAX_ARGS" ]; then
		bun test "${files[@]}" || code=$?
	else
		for file in "${files[@]}"; do
			chunk+=("$file")
			count=$((count + 1))
			if [ "$count" -ge "$BATCH" ]; then
				bun test "${chunk[@]}" || code=$?
				chunk=()
				count=0
			fi
		done
		if [ "$count" -gt 0 ]; then
			bun test "${chunk[@]}" || code=$?
		fi
	fi
	end=$(date +%s)
	local elapsed=$((end - start))
	echo
	echo "  elapsed: ${elapsed}s   exit: $code"
	if [ "$budget" -gt 0 ] && [ "$elapsed" -gt "$budget" ]; then
		echo "  OVER BUDGET: ${elapsed}s > ${budget}s - the $kind lane must not grow"
		return 1
	fi
	return $code
}

case "${1:---fast}" in
	--fast) run_lane fast "$BUDGET" ;;
	--slow) run_lane slow 0 ;;
	--all) run_lane fast 0 && run_lane slow 0 ;;
	*)
		echo "usage: fast-tests.sh [--fast|--slow|--all]" >&2
		exit 2
		;;
esac
