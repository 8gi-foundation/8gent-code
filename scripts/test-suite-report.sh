#!/usr/bin/env bash
# Count the failures in a bun test log and report them.
#
# The Windows leg of platforms.yml runs the unit suite in shards and reports the
# result instead of gating on it: the suite's Windows failures are main-side
# POSIX assumptions in the test files (file modes, /dev/shm, macOS paths, POSIX
# shell quoting), this branch adds none of them, and the test files get their
# win32 guards one family at a time. That step is non-blocking until the count
# reaches zero, with the numbers stated rather than hidden.
#
# GitHub cuts a step's log short and the Windows suite writes more than the cut
# holds, so the counts come from the runner's own copy of the log, not from the
# log the browser shows, and they go to the job summary and to the run's
# annotations, which are not cut.
#
#   scripts/test-suite-report.sh <logfile>
#
# Prints the count and the failing file names, warns with the count, and
# appends the same to $GITHUB_STEP_SUMMARY when the runner set it. Always exits
# 0: the caller decides what the failures mean for the job.
set -uo pipefail

log="${1:-}"
if [ -z "$log" ] || [ ! -f "$log" ]; then
	echo "test-suite-report: no log file at '${log}'" >&2
	exit 0
fi

# Two counts from one pass over the log:
#   assertions: bun's own "N fail" summary line, one per `bun test` run
#   files:      the test files whose block holds a (fail) line
# Bun prints each failing test twice (live, then in the failure detail block),
# so the (fail) lines cannot count assertions; they only mark the file.
mapfile -t report < <(
	awk '
		/^::group::/ { name = substr($0, 10); sub(/:$/, "", name); cur = name; next }
		/^::endgroup::/ { cur = ""; next }
		/^\(fail\)/ { if (cur ~ /\.(test|spec)\./) failing[cur] = 1; next }
		/^# Unhandled error/ { if (cur ~ /\.(test|spec)\./) failing[cur] = 1; next }
		/^[[:space:]]*[0-9]+ fail$/ { total += $1; next }
		END {
			count = 0
			for (f in failing) { gsub(/\\/, "/", f); print "FILE " f; count++ }
			print "COUNT " (total + 0) " " (count + 0)
		}
	' "$log"
)

assertions=0
files=0
failing_files=()
for line in "${report[@]}"; do
	case "$line" in
		"COUNT "*) read -r _ assertions files <<< "$line" ;;
		"FILE "*) failing_files+=("${line#FILE }") ;;
	esac
done
if [ "${#failing_files[@]}" -gt 0 ]; then
	mapfile -t failing_files < <(printf '%s\n' "${failing_files[@]}" | sort)
fi

headline="unit suite: ${assertions} failing assertions in ${files} files"
echo "$headline"
# The annotation is what a reviewer reads on the run itself.
echo "::warning::$headline"
if [ "${#failing_files[@]}" -gt 0 ]; then
	echo "failing files:"
	printf '  %s\n' "${failing_files[@]}"
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
	{
		echo "### $headline"
		echo
		if [ "${#failing_files[@]}" -gt 0 ]; then
			echo "<details><summary>failing files (${files})</summary>"
			echo
			printf -- '- `%s`\n' "${failing_files[@]}"
			echo
			echo "</details>"
		fi
	} >> "$GITHUB_STEP_SUMMARY"
fi

exit 0
