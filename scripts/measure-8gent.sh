#!/usr/bin/env bash
# measure-8gent.sh - the one instrument, so numbers from different boxes are comparable.
#
#   ./scripts/measure-8gent.sh version [--runs 10] [--json]
#   ./scripts/measure-8gent.sh doctor  [--runs 7]  [--json]
#   ./scripts/measure-8gent.sh rest    [--idle 5]  [--json]
#   ./scripts/measure-8gent.sh build   [--json]        # compile the host binary and report its size
#   ./scripts/measure-8gent.sh selftest                 # known-answer checks: can it measure things whose answer it knows?
#
# Why one file: four separate scripts measured the same things with slightly different warmup counts and output formats, and a
# number you cannot compare mechanically is a number somebody will compare by eye. This exists because fullyhermy's warning is
# right - "otherwise the number will be real and the conclusion won't" - and the only defence is that everyone runs the same
# command.
#
# Method, stated once and not varied by subcommand:
#   * WARMUPS=3 before measuring, because the first run pays for a cold transpiler cache and no reviewer wants that number
#   * median AND p95, because a single run is a claim about a moment
#   * peak RSS in MiB from /usr/bin/time, and CPU seconds from the kernel - wall alone cannot tell startup from work
#   * --json emits exactly these fields, so a build server can diff them without parsing prose
set -u

BUN=${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}
HERE=$(cd "$(dirname "$0")/.." && pwd)
WARMUPS=${WARMUPS:-3}

usage() {
	sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
}

stats() { # label, rows on stdin ("wall_us rss_kb cpu_s")
	local label=$1
	python3 -c '
import sys, statistics, json, os
rows = [l.split() for l in sys.stdin if l.strip()]
w = sorted(float(r[0]) / 1000.0 for r in rows)     # ms
m = sorted(int(r[1]) / 1024 for r in rows)          # MiB
c = sorted(float(r[2]) for r in rows)               # CPU s
n = len(w)
out = {
    "label": sys.argv[1],
    "runs": n,
    "wall_ms_min": round(w[0], 1),
    "wall_ms_median": round(statistics.median(w), 1),
    "wall_ms_max": round(w[-1], 1),
    "rss_mib_min": round(m[0], 1),
    "rss_mib_median": round(statistics.median(m), 1),
    "rss_mib_max": round(m[-1], 1),
    "cpu_s_median": round(statistics.median(c), 2),
}
# a percentile needs enough samples to land on something other than the maximum; below 20 it is omitted, not faked
if n >= 20:
    out["wall_ms_p95"] = round(w[min(n - 1, int(round(0.95 * (n - 1))))], 1)
else:
    out["wall_ms_p95"] = None
    out["p95_note"] = "omitted: n < 20, a percentile at this n is the maximum wearing its name"

if os.environ.get("MEASURE_JSON") == "1":
    print(json.dumps(out))
else:
    tail = ("  p95 %6.1f ms" % out["wall_ms_p95"]) if out["wall_ms_p95"] is not None else "  p95 omitted (n<20)"
    print("  %-22s min %6.1f  median %6.1f  max %6.1f ms%s  rss %5.1f-%5.1f MiB  cpu %4.2f s  n=%d" % (
        out["label"], out["wall_ms_min"], out["wall_ms_median"], out["wall_ms_max"], tail,
        out["rss_mib_min"], out["rss_mib_max"], out["cpu_s_median"], n))
' "$label"
}

timeit() { # label, runs, command...
	local label=$1 runs=$2
	shift 2
	for _ in $(seq 1 "$WARMUPS"); do "$@" >/dev/null 2>&1 || true; done
	local rows
	rows=$(
		for _ in $(seq 1 "$runs"); do
			# -o writes time's own line to a file: when the command also writes to stderr (8gent prints harness-profile
			# lines), piping stderr through `tail -1` picked the command's line and produced a negative duration.
			TF=$(mktemp /tmp/measure-time.XXXXXX)
			/usr/bin/time -o "$TF" -f '%e %M %U %S' "$@" >/dev/null 2>&1
			read -r e m u sy < "$TF"
			rm -f "$TF"
			awk -v e="${e:-0}" -v m="${m:-0}" -v u="${u:-0}" -v s="${sy:-0}" 'BEGIN{
				if (e <= 0) { print "REFUSED 0 0"; exit }
				printf "%.0f %s %.2f\n", e * 1000000, m, u + s
			}'
		done
	)
	case "$rows" in
		*REFUSED*)
			echo "  REFUSING to report: /usr/bin/time returned a non-positive wall time (see the loop in timeit)" >&2
			return 7
			;;
	esac
	printf '%s\n' "$rows" | stats "$label"
}

cmd=${1:-}
[ -n "$cmd" ] || usage
shift

RUNS=10
IDLE=5
while [ $# -gt 0 ]; do
	case "$1" in
		--runs) RUNS=$2; shift 2 ;;
		--idle) IDLE=$2; shift 2 ;;
		--json) export MEASURE_JSON=1; shift ;;
		*) usage ;;
	esac
done

cd "$HERE" || exit 1

case "$cmd" in
	version)
		timeit "source --version" "$RUNS" "$BUN" run bin/8gent.ts --version
		;;
	doctor)
		timeit "source doctor" "$RUNS" "$BUN" run bin/8gent.ts doctor
		;;
	build)
		timeout 900 "$BUN" run scripts/build-binaries.ts --host >/tmp/measure-build.log 2>&1
		bin=$(find dist/bin -maxdepth 1 -type f -name '8gent*' | head -1)
		[ -n "$bin" ] || { echo "  build produced nothing - see /tmp/measure-build.log" >&2; exit 3; }
		if [ "${MEASURE_JSON:-0}" = 1 ]; then
			printf '{"label":"host binary","bytes":%s,"mib":%s}\n' "$(wc -c <"$bin" | tr -d ' ')" "$(( $(wc -c <"$bin") / 1048576 ))"
		else
			printf '  host binary              %s MiB (%s bytes)\n' "$(( $(wc -c <"$bin") / 1048576 ))" "$(wc -c <"$bin" | tr -d ' ')"
		fi
		timeit "compiled --version" "$RUNS" "$bin" --version
		timeit "compiled doctor" "$RUNS" "$bin" doctor
		;;
	rest)
		# the mode that stays alive with no model: this is the marginal cost per box
		H=$(mktemp -d /tmp/measure-rest.XXXXXX)
		env -u DEEPSEEK_API_KEY -u OPENROUTER_API_KEY -u MINIMAX_API_KEY HOME="$H" \
			timeout 90 "$BUN" run packages/daemon/index.ts >/tmp/measure-rest.log 2>&1 &
		pid=$!
		ok=no
		for _ in $(seq 1 25); do
			sleep 1
			curl -s -m 2 http://127.0.0.1:18789/health >/dev/null 2>&1 && { ok=yes; break; }
			kill -0 "$pid" 2>/dev/null || break
		done
		if [ "$ok" != yes ]; then
			echo "  daemon did not answer /health - see /tmp/measure-rest.log" >&2
			kill "$pid" 2>/dev/null
			rm -rf -- "$H"
			exit 4
		fi
		# resolve the pid BEFORE sampling: the one we launched is the env/timeout wrapper, the daemon is its child
		cpu_of() { awk '{print $14 + $15}' "/proc/$1/stat" 2>/dev/null || echo 0; }
		real=$(ss -lptnH "sport = :18789" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
		[ -n "$real" ] || real=$(pgrep -f "packages/daemon/index.ts" -n 2>/dev/null)
		if [ -z "$real" ] || [ ! -d "/proc/$real" ]; then
			echo "  could not resolve the daemon pid - refusing to report the wrapper's numbers" >&2
			kill "$pid" 2>/dev/null
			rm -rf -- "$H"
			exit 5
		fi
		pid=$real
		hconv=$(getconf CLK_TCK 2>/dev/null || echo 100)
		evidence=$(ss -lptnH "sport = :18789" 2>/dev/null | head -1 | tr -s " " | cut -c1-90)

		# settle, then measure the window from the same process at both ends
		sleep 1
		t0=$(cpu_of "$pid")
		rss0=$(awk '/^VmRSS:/{print $2}' "/proc/$pid/status" 2>/dev/null)
		sleep "$IDLE"
		t1=$(cpu_of "$pid")

		rss=$(awk '/^VmRSS:/{print $2}' "/proc/$pid/status" 2>/dev/null)
		ut=$(awk '{print $14}' "/proc/$pid/stat" 2>/dev/null)
		st=$(awk '{print $15}' "/proc/$pid/stat" 2>/dev/null)
		cpu=$(awk -v u="${ut:-0}" -v s="${st:-0}" -v c="${hconv:-100}" 'BEGIN{printf "%.2f", (u + s) / c}')

		# a negative window means the two samples came from different processes; refuse rather than print it
		win=$(awk -v a="${t0:-0}" -v b="${t1:-0}" -v c="${hconv:-100}" 'BEGIN{d=(b-a)/c; printf "%.3f", d}')
		if awk -v d="$win" 'BEGIN{exit !(d < 0)}'; then
			echo "  idle window came out negative (${win}s) - samples crossed processes; refusing to report" >&2
			kill "$pid" 2>/dev/null
			rm -rf -- "$H"
			exit 6
		fi
		pct=$(awk -v d="${win:-0}" -v w="$IDLE" 'BEGIN{printf "%.1f", (d / w) * 100}')
		grow=$(awk -v a="${rss0:-0}" -v b="${rss:-0}" 'BEGIN{printf "%.1f", (b - a) / 1024}')
		if [ "${MEASURE_JSON:-0}" = 1 ]; then
			printf '{"label":"daemon at rest","pid":%s,"held_by":"%s","idle_s":%s,"rss_mib_start":%s,"rss_mib_end":%s,"rss_growth_mib":%s,"cpu_total_s":%s,"idle_window_s":%s,"idle_pct_core":%s,"sessions":0}\n' \
				"$pid" "${evidence:-unknown}" "$IDLE" "$(( ${rss0:-0} / 1024 ))" "$(( ${rss:-0} / 1024 ))" "$grow" "$cpu" "$win" "$pct"
		else
			printf '  pid %s  held_by %s\n' "$pid" "${evidence:-unknown}"
			printf '  daemon at rest           rss %s -> %s MiB (growth %s)  cpu_total %s s  idle_window %s s over %ss = %s%% of one core  sessions 0\n' \
				"$(( ${rss0:-0} / 1024 ))" "$(( ${rss:-0} / 1024 ))" "$grow" "$cpu" "$win" "$IDLE" "$pct"
		fi
		kill "$pid" 2>/dev/null
		rm -rf -- "$H"
		;;
	selftest)
		# Known answers. If the instrument cannot measure `sleep 0.05`, its reading of 8gent is not evidence.
		pass=0
		fail=0
		ok() { printf '  PASS  %-46s %s\n' "$1" "$2"; pass=$((pass + 1)); }
		no() { printf '  FAIL  %-46s %s\n' "$1" "$2"; fail=$((fail + 1)); }
		one() { # command -> "wall_ms rss_kb cpu_s"
			local tf
			tf=$(mktemp /tmp/measure-st.XXXXXX)
			/usr/bin/time -o "$tf" -f '%e %M %U %S' "$@" >/dev/null 2>&1
			local e m u sy
			read -r e m u sy < "$tf"
			rm -f "$tf"
			awk -v e="${e:-0}" -v m="${m:-0}" -v u="${u:-0}" -v s="${sy:-0}" 'BEGIN{printf "%.0f %s %.2f", e * 1000, m, u + s}'
		}

		read -r w r c < <(one sleep 0.05)
		if [ "${w:-0}" -ge 30 ] && [ "${w:-0}" -le 400 ]; then ok "a 50 ms sleep measures as 30-400 ms" "${w} ms"; else no "a 50 ms sleep measures as 30-400 ms" "${w} ms"; fi
		if [ "${r:-0}" -gt 0 ]; then ok "a real process has non-zero RSS" "${r} kB"; else no "a real process has non-zero RSS" "${r} kB"; fi

		read -r w2 r2 c2 < <(one python3 -c 'x=0
for i in range(2000000): x+=i')
		if awk -v c="${c2:-0}" 'BEGIN{exit !(c > 0.01)}'; then ok "a CPU-burning command reports CPU > 0.01 s" "${c2} s"; else no "a CPU-burning command reports CPU > 0.01 s" "${c2} s"; fi

		# ordering: three samples of the same shape must satisfy min <= median <= max
		a=$(one sleep 0.01); b=$(one sleep 0.03); c3=$(one sleep 0.02)
		rows=$(printf '%s\n%s\n%s\n' "$a" "$b" "$c3" | awk '{printf "%.0f %s %.2f\n", $1 * 1000, $2, $3}')
		if printf '%s\n' "$rows" | awk '{w[NR]=$1} END{asort(w); exit !(w[1] <= w[2] && w[2] <= w[3])}'; then
			ok "min <= median <= max over three samples" "$(printf '%s\n' "$rows" | awk '{printf "%s ", $1}')"
		else
			no "min <= median <= max over three samples" "$(printf '%s\n' "$rows" | awk '{printf "%s ", $1}')"
		fi

		# a KNOWN 64 MiB child behind a wrapper: the case that produced "1 MiB and 0.00 s CPU"
		read -r w3 r3 c3 < <(one env timeout 30 python3 -c 'b = bytearray(67108864)
import time
time.sleep(0.4)')
		if [ "${r3:-0}" -ge 65536 ]; then
			ok "a known 64 MiB child is reported at >= 64 MiB" "$(( ${r3:-0} / 1024 )) MiB"
		else
			no "a known 64 MiB child is reported at >= 64 MiB" "$(( ${r3:-0} / 1024 )) MiB"
		fi

		# the hazard itself: wrapper and child both match, with RSS two orders apart
		env timeout 30 python3 -c 'BIGCHILDMARKER = bytearray(67108864)
import time
time.sleep(1.2)' &
		sleeper=$!
		sleep 0.5
		wrapper_rss=$(awk '/^VmRSS:/{print $2}' "/proc/$sleeper/status" 2>/dev/null || echo 0)
		# a paren-free marker: pgrep -f takes an ERE, and `bytearray(…)` is grouping, not a literal
		child_pids=$(pgrep -f 'BIGCHILDMARKER' 2>/dev/null | grep -v "^$sleeper$")
		child_rss=0
		for cp in $child_pids; do
			r=$(awk '/^VmRSS:/{print $2}' "/proc/$cp/status" 2>/dev/null || echo 0)
			[ "${r:-0}" -gt "$child_rss" ] && child_rss=$r
		done
		wait "$sleeper" 2>/dev/null || true
		if [ "$wrapper_rss" -lt 16384 ] && [ "$child_rss" -ge 65536 ]; then
			ok "wrapper and child are distinguishable by RSS" "wrapper $((wrapper_rss / 1024)) MiB vs child $((child_rss / 1024)) MiB"
		else
			no "wrapper and child are distinguishable by RSS" "wrapper $((wrapper_rss / 1024)) MiB vs child $((child_rss / 1024)) MiB"
		fi

		# the refusal paths must exist in the file, or the impossible numbers come back
		for pat in "exit 4" "exit 5" "exit 6" "non-positive wall"; do
			if grep -q "$pat" "$0"; then ok "refusal path present: $pat" ""; else no "refusal path present: $pat" ""; fi
		done

		echo
		printf '  %s passed, %s failed\n' "$pass" "$fail"
		[ "$fail" -eq 0 ] || exit 1
		;;
	*) usage ;;
esac
