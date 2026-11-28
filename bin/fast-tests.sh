#!/usr/bin/env bash
# The fast half of the suite: what a person waits for while they work.
#
# Measured 2026-11-28 on this repo (e55b4d80):
#   this script   181s   1,787 tests across 133 files
#   the whole suite  ~43.7 min locally, ~25 min in Linux CI
#
# The split is by COST, not by importance. The slow half is slow because it exercises the
# OS sandbox (Landlock, bwrap), the daemon and the computer-use paths - real work, but
# work a person does not need on every keystroke.
#
#   bin/fast-tests.sh          the fast half
#   bin/fast-tests.sh --slow   the slow half (the rest of packages/)
#   bin/fast-tests.sh --all    everything
#
# Nothing here hides a failure: the exit code is the test runner's, and the summary is
# printed. A fast suite that lies about failures is worse than a slow one.
set -u

FAST_PACKAGES="ai core decide hooks providers specifications tools types"

run() { # package list
	local list="$1" start end
	start=$(date +%s)
	# shellcheck disable=SC2086
	bun test $list
	local code=$?
	end=$(date +%s)
	echo
	echo "  elapsed: $((end - start))s   exit: $code"
	return $code
}

case "${1:---fast}" in
	--fast)
		echo "== the fast half: packages $FAST_PACKAGES"
		run "packages/$FAST_PACKAGES"
		;;
	--slow)
		echo "== the slow half: everything that is not fast"
		# shellcheck disable=SC2086
		local all
		all=$(ls packages | grep -v -E "^($(echo $FAST_PACKAGES | tr ' ' '|'))$" | sed 's/^/packages\//')
		run "$all"
		;;
	--all)
		echo "== everything"
		run "packages/"
		;;
	*)
		echo "usage: fast-tests.sh [--fast|--slow|--all]" >&2
		exit 2
		;;
esac
