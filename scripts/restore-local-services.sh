#!/bin/bash
# Bring the local services back after a WSL restart or wedge.
#
# The failure this exists for: the WSL instance dies - under memory pressure the
# Windows pagefile gives out first, and the instance goes with it - and the
# daemon, the three forgejo runners and Docker's socket inside the distro all
# come back down with it. Restoring them by hand is eight commands in an order
# that matters, and every one of them was wrong on the first attempt.
#
#   bash scripts/restore-local-services.sh          restore and verify
#   bash scripts/restore-local-services.sh --check  verify only, change nothing
#
# Why tmux, and not nohup: a process started from a tool call is killed when
# that call's process tree ends. `setsid` does not escape a tree kill. A
# detached tmux session does, and it is what the daemon has to run under to
# survive the session that started it.
#
# Why Docker's settings are edited by hand: Docker Desktop's WSL integration
# (Settings > Resources > WSL Integration) is what puts /var/run/docker.sock
# inside this distro. With it off the runners cannot start, and the error they
# give is about `docker_host`, which names the wrong thing entirely.
set -u

DATA_DIR="${EIGHT_DATA_DIR:-$HOME/.8gent}"
BUN143="${BUN143:-/home/artale/bun143/bin/bun}"
RUNNER_DIRS=(
	/home/artale/runner-ship
	/home/artale/runner-artale
	/home/artale/runner-mirror
	/home/artale/forgejo/runner
)

say() { printf '%s\n' "$*"; }

have_docker_socket() { [ -S /var/run/docker.sock ]; }

docker_ready() {
	have_docker_socket && timeout 20 /usr/bin/docker version --format '{{.Server.Version}}' >/dev/null 2>&1
}

start_docker() {
	if docker_ready; then
		say "docker: already up"
		return 0
	fi
	say "docker: the engine is not answering"
	say "  enable Docker Desktop's WSL integration, or run scripts/restore-docker-integration.sh"
	return 1
}

start_daemon() {
	if pgrep -f 'packages/daemon/scripts/start-local' >/dev/null 2>&1; then
		say "daemon: already running"
		return 0
	fi
	mkdir -p "$DATA_DIR"
	tmux new-session -d -s 8gent-daemon \
		"cd /home/artale/wide && export PATH=$BUN143:\$PATH && exec $BUN143 run daemon:local 2>&1 | tee -a $DATA_DIR/daemon.out"
	say "daemon: started in tmux session 8gent-daemon"
}

start_runners() {
	# Exactly one runner per registration. A runner that cannot find the Docker
	# socket does NOT exit - it retries - so starting a second set leaves two
	# runners polling under one registration, and either can take the same job.
	# That is the double-dispatch failure again, reached from a different
	# direction, so the restore is deterministic: stop every runner, then start
	# one of each.
	local stale
	stale=$(pgrep -x forgejo-runner | tr '\n' ' ')
	if [ -n "${stale// /}" ]; then
		say "runners: stopping the stale ones ($(echo "$stale" | wc -w))"
		# shellcheck disable=SC2086
		kill $stale 2>/dev/null
		sleep 3
		# shellcheck disable=SC2086
		kill -9 $stale 2>/dev/null
	fi
	for dir in "${RUNNER_DIRS[@]}"; do
		[ -f "$dir/config.yml" ] || continue
		name=$(basename "$dir")
		tmux kill-session -t "runner-$name" 2>/dev/null || true
		tmux new-session -d -s "runner-$name" \
			"cd $dir && exec ./forgejo-runner daemon -c config.yml 2>&1 | tee -a $dir/run.log"
		say "runner-$name: started"
	done
}

report() {
	say ""
	say "--- state ---"
	say "tmux sessions:"
	tmux ls 2>&1 | sed 's/^/  /'
	say "daemon processes:  $(pgrep -f 'packages/daemon/scripts/start-local' | wc -l)"
	# -x matches the process NAME, so the shell wrapper around each runner is not
	# counted as a second runner. Counting wrappers is how one registration ends
	# up with two runners.
	say "runner processes:  $(pgrep -x forgejo-runner | wc -l)"
	say "runner identities:"
	for dir in "${RUNNER_DIRS[@]}"; do
		[ -f "$dir/run.log" ] || continue
		id=$(grep -o 'runner: [a-z-]*' "$dir/run.log" 2>/dev/null | tail -1)
		[ -n "$id" ] && say "  $(basename "$dir"): $id"
	done
	if have_docker_socket; then
		say "docker socket: present"
	else
		say "docker socket: MISSING"
	fi
	if [ -f "$DATA_DIR/cron.json" ]; then
		say "scheduled controls:"
		python3 - "$DATA_DIR/cron.json" <<'PY'
import json, sys
jobs = json.load(open(sys.argv[1]))
for j in jobs:
    if str(j.get("name", "")).startswith("control:"):
        print(f"  {j['name']:38} lastRun={str(j.get('lastRun'))[:19]}")
PY
	fi
}

if [ "${1:-}" = "--check" ]; then
	report
	exit 0
fi

if ! start_docker; then
	# The daemon does not need Docker - it runs the scheduled controls and serves
	# the gateway. Only the runners' container executor does. So this is a
	# warning, not a reason to leave the daemon down too.
	say "  (continuing: the daemon does not need Docker, the runners do)"
fi
start_daemon
start_runners
sleep 12
report
exit 0
