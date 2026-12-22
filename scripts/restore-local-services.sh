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
# The config that belongs to each runner directory, from ci/runner/configs.
# The config decides what a job can reach, so it is in the repo and installed
# from there; the registration secret is not.
RUNNER_CONFIGS=(
	runner-ship.yml
	runner-artale.yml
	runner-mirror.yml
	forgejo-runner.yml
)
# The image the runners that run OUR repositories use. Built from
# ci/runner/Dockerfile, whose base is pinned by digest.
CI_IMAGE="8gent-ci:node20"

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

install_runner_configs() {
	# The runner's config decides what a job can reach: which image it runs on,
	# whether the seccomp profile is relaxed, and - by the absence of a
	# `privileged` or `network: host` key - whether the job stays inside a
	# container at all. That config used to exist only on this machine, so it
	# was neither reviewed nor restorable: a rebuilt box could come back with a
	# different boundary and nothing would say so.
	local repo=/home/artale/wide
	local i dir cfg
	for i in "${!RUNNER_DIRS[@]}"; do
		dir="${RUNNER_DIRS[$i]}"
		cfg="$repo/ci/runner/configs/${RUNNER_CONFIGS[$i]}"
		[ -d "$dir" ] || continue
		if [ -f "$cfg" ] && ! cmp -s "$cfg" "$dir/config.yml" 2>/dev/null; then
			cp "$cfg" "$dir/config.yml"
			say "runner-$(basename "$dir"): config installed from the repo"
		fi
		# The registration secret is written by the runner, and it lands
		# world-readable. Anyone who can read it can register as this runner
		# and take its jobs. This regressed once already - the file was 644 on
		# three of the four runners - so it is enforced here rather than fixed
		# by hand and forgotten.
		if [ -f "$dir/.runner" ]; then
			chmod 600 "$dir/.runner"
		fi
	done
}

ensure_ci_image() {
	# The runners that run our repositories run the image this repo builds.
	# If it is missing, a job fails - and the failure would be "image not
	# found" on a tag that exists only on this machine, which is a confusing
	# way to learn that the box was rebuilt. Build it from the pinned
	# Dockerfile instead.
	if timeout 20 /usr/bin/docker image inspect "$CI_IMAGE" >/dev/null 2>&1; then
		say "ci image: $CI_IMAGE present"
		return 0
	fi
	say "ci image: $CI_IMAGE missing, building it from ci/runner/Dockerfile"
	if (cd /home/artale/wide && timeout 1800 /usr/bin/docker build -t "$CI_IMAGE" -f ci/runner/Dockerfile . >/tmp/ci-image-build.log 2>&1); then
		say "ci image: built"
	else
		say "ci image: BUILD FAILED (see /tmp/ci-image-build.log)"
		return 1
	fi
}

ensure_sandbox() {
	# The controls run inside an unprivileged bubblewrap sandbox, because they
	# run as the daemon's user and that user holds the daemon's token, the
	# provider credentials and the Forgejo runners' registration secrets. If
	# bubblewrap is missing, the controls CANNOT be sandboxed - so they must not
	# run, and the wrapper refuses with a loud failure rather than quietly
	# running unsandboxed.
	#
	# bubblewrap is not installed on the host and installing it needs root. It
	# IS in the CI image, and it is a single static binary, so it is taken out
	# of the image instead.
	local target="$DATA_DIR/bin/bwrap"
	if [ -x "$target" ]; then
		say "sandbox: bubblewrap present"
		return 0
	fi
	if ! docker_ready; then
		say "sandbox: bubblewrap missing and Docker is not up - the controls will refuse to run"
		return 1
	fi
	mkdir -p "$DATA_DIR/bin"
	say "sandbox: taking bubblewrap out of the CI image"
	local cid
	cid=$(timeout 30 /usr/bin/docker create "$CI_IMAGE" 2>/dev/null)
	if [ -z "$cid" ]; then
		say "sandbox: could not create a container from $CI_IMAGE"
		return 1
	fi
	timeout 60 /usr/bin/docker cp "$cid":/usr/bin/bwrap "$target" >/dev/null 2>&1
	timeout 30 /usr/bin/docker rm "$cid" >/dev/null 2>&1
	chmod 755 "$target" 2>/dev/null
	if [ ! -x "$target" ]; then
		say "sandbox: bubblewrap could not be extracted - the controls will refuse to run"
		return 1
	fi
	say "sandbox: bubblewrap installed at $target"
}

register_controls() {
	# The scheduler's job file is read by the daemon when it starts, so the
	# controls have to be registered BEFORE the daemon comes up. The registrar
	# refuses to write while a daemon is running, which is the right guard and
	# the wrong order - so it runs here, first.
	if pgrep -f 'packages/daemon/scripts/start-local' >/dev/null 2>&1; then
		say "controls: the daemon is already running, leaving the job file alone"
		return 0
	fi
	(cd /home/artale/wide && node scripts/register-control-crons.mjs >/dev/null 2>&1)
	case $? in
		0) say "controls: registered" ;;
		6) say "controls: a daemon is running, leaving the job file alone" ;;
		*) say "controls: registration did not succeed" ;;
	esac
}

start_daemon() {
	if pgrep -f 'packages/daemon/scripts/start-local' >/dev/null 2>&1; then
		say "daemon: already running"
		return 0
	fi
	mkdir -p "$DATA_DIR"
	# The daemon is started by its ABSOLUTE path.
	#
	# The old form was `export PATH=$BUN143:$PATH && exec $BUN143 run daemon:local`.
	# $BUN143 is the path to the BINARY, so putting it on PATH puts a file on
	# PATH where a directory is expected, and the `bun` that then answers is
	# whatever the inherited PATH had first. On this box that is the Windows
	# shim, which resolves the workspace alias against a UNC path and dies with
	# "Cannot find module '@8gent/eyes/marlin'" - under "Bun v1.4.2 (Windows
	# x64)". The restore script said "daemon: started" and left nothing
	# running, and the controls were silent for two days.
	#
	# The log is a redirection rather than a pipe, because `exec cmd | tee` does
	# not exec: the shell forks a subshell for the pipeline and the session
	# lives on that subshell's terms rather than the daemon's.
	#
	# The daemon's PATH must carry the LINUX bun's directory, not the binary.
	#
	# The daemon is started by the absolute path above, so the daemon itself
	# runs the right bun. But its PATH is inherited, and on this box that
	# inherited PATH resolves `bun` to the WINDOWS npm shim
	# (/mnt/c/Users/Artale/AppData/Roaming/npm/bun). Every control runs inside
	# `run-control.sh`, which binds the bun it finds on PATH into the sandbox
	# and sets PATH=/bun:... inside it - so the sandbox got the Windows shim,
	# and every sandboxed control exited 127 with "bun: not found".
	#
	# Seven controls were red for a day and nobody saw it, because the recorder
	# writes the verdict to a file and to the bus, and nothing read either.
	#
	# The directory, not the file: putting the binary on PATH puts a file
	# where a directory is expected, and the `bun` that then answers is
	# whatever the inherited PATH had first.
	local bun_dir
	bun_dir=$(dirname "$BUN143")
	tmux new-session -d -s 8gent-daemon \
		"cd /home/artale/wide && export PATH=$bun_dir:\$PATH && exec $BUN143 --config=bin/bunfig.empty.toml run packages/daemon/scripts/start-local.ts >> $DATA_DIR/daemon.out 2>&1"
	# Starting is not the same as running. A start that reports success and
	# leaves nothing running is a start that reports something it did not
	# measure, so the check is the point, not the politeness.
	sleep 8
	if pgrep -f 'packages/daemon/scripts/start-local' >/dev/null 2>&1; then
		say "daemon: started in tmux session 8gent-daemon, and it is running"
		return 0
	fi
	say "daemon: the session was created but the daemon is NOT running"
	say "  (the last thing it said:)"
	tail -6 "$DATA_DIR/daemon.out" 2>/dev/null | sed 's/^/    /'
	return 1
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
	# A report that cannot fail is not a control. Every finding below is
	# counted, and `--check` exits non-zero when the count is not zero, so the
	# verdict is in the exit code and not only in the text. Before this, the
	# audit printed "DIFFERS from the repo" and "WORLD READABLE" and then
	# exited 0 whatever it had found - indistinguishable, to anything that
	# reads an exit code, from an audit that had found nothing.
	local problems=0
	say ""
	say "--- state ---"
	say "tmux sessions:"
	tmux ls 2>&1 | sed 's/^/  /'
	say "daemon processes:  $(pgrep -f 'packages/daemon/scripts/start-local' | wc -l)"
	# -x matches the process NAME, so the shell wrapper around each runner is not
	# counted as a second runner. Counting wrappers is how one registration ends
	# up with two runners.
	local runner_count runner_dirs daemon_count
	runner_count=$(pgrep -x forgejo-runner | wc -l)
	runner_dirs=${#RUNNER_DIRS[@]}
	daemon_count=$(pgrep -f 'packages/daemon/scripts/start-local' | wc -l)
	say "runner processes:  $runner_count"
	# A runner that is configured, registered and secret-protected, and is not
	# running, is not a runner. Every other check in this audit reads a file,
	# so a dead runner and a dead daemon passed all of them: the audit said
	# the machine matched the repo while the repo's own runner was gone.
	if [ "$runner_count" -lt "$runner_dirs" ]; then
		say "NOT ALL RUNNERS ARE RUNNING: $runner_count of $runner_dirs"
		problems=$((problems + 1))
	fi
	if [ "$daemon_count" -eq 0 ]; then
		say "THE DAEMON IS NOT RUNNING"
		problems=$((problems + 1))
	fi
	# A count is not a roster. Each runner has a session named after its
	# directory, so the audit can say which one is missing rather than that
	# one of them is: "3 of 4" tells you nothing about whether the estate's
	# own runner is among the three.
	local missing=""
	for dir in "${RUNNER_DIRS[@]}"; do
		local name="runner-$(basename "$dir")"
		tmux has-session -t "$name" 2>/dev/null || missing="$missing $name"
	done
	if [ -n "$missing" ]; then
		say "RUNNERS NOT RUNNING:$missing"
		problems=$((problems + 1))
	fi
	say "runner identities:"
	for dir in "${RUNNER_DIRS[@]}"; do
		[ -f "$dir/run.log" ] || continue
		id=$(grep -o 'runner: [a-z-]*' "$dir/run.log" 2>/dev/null | tail -1)
		[ -n "$id" ] && say "  $(basename "$dir"): $id"
	done
	# The two facts that decide the boundary: is the config the one the repo
	# names, and is the registration secret readable by anyone else.
	say "runner configs (repo vs machine):"
	local i
	for i in "${!RUNNER_DIRS[@]}"; do
		local dir="${RUNNER_DIRS[$i]}" cfg="/home/artale/wide/ci/runner/configs/${RUNNER_CONFIGS[$i]}"
		if [ ! -d "$dir" ]; then
			# A runner that is not there is not a runner that matches. The
			# arrays above are the truth about which runners this host has,
			# so a directory that has gone is a fact the audit cannot
			# answer - and an axis the record cannot answer is unmeasured,
			# never healthy.
			say "  $(basename "$dir"): NOT PRESENT - not measured"
			problems=$((problems + 1))
			continue
		fi
		if [ ! -f "$cfg" ]; then
			say "  $(basename "$dir"): the repo has no config for this runner"
			problems=$((problems + 1))
			continue
		fi
		if [ ! -f "$dir/config.yml" ]; then
			say "  $(basename "$dir"): NO CONFIG ON THE MACHINE"
			problems=$((problems + 1))
		elif cmp -s "$cfg" "$dir/config.yml"; then
			say "  $(basename "$dir"): matches the repo"
		else
			say "  $(basename "$dir"): DIFFERS from the repo"
			problems=$((problems + 1))
		fi
	done
	say "runner secrets (.runner):"
	for dir in "${RUNNER_DIRS[@]}"; do
		[ -f "$dir/.runner" ] || continue
		local mode
		mode=$(stat -c '%a' "$dir/.runner" 2>/dev/null)
		if [ "$mode" = "600" ]; then
			say "  $(basename "$dir"): $mode"
		else
			say "  $(basename "$dir"): $mode  <- WORLD READABLE"
			problems=$((problems + 1))
		fi
	done
	# The daemon's own secrets at rest. The operator token in daemon.token is
	# what a caller presents to the gateway, and auth-proxy.json holds the
	# provider credentials. OpenCode's breach was exactly this: stored
	# provider keys, read by someone who should not have had them. The daemon
	# writes its token at mode 600 by construction (packages/daemon/local-link.ts),
	# but a property that is written correctly once is not a property anyone
	# is watching - and a mode can be changed by anything that runs as this
	# user.
	#
	# The check is "no world bits", not "exactly 600": a group-readable secret
	# is a deliberate choice and is not this audit's business.
	say "daemon secrets (at rest):"
	if [ -d "$DATA_DIR" ]; then
		local dmode
		dmode=$(stat -c '%a' "$DATA_DIR" 2>/dev/null)
		case "$dmode" in
			*[1-7])
				say "  $(basename "$DATA_DIR"): $dmode  <- READABLE BY OTHERS"
				problems=$((problems + 1))
				;;
			*) say "  $(basename "$DATA_DIR"): $dmode" ;;
		esac
	fi
	for f in daemon.token daemon.json auth-proxy.json; do
		[ -f "$DATA_DIR/$f" ] || continue
		local fmode
		fmode=$(stat -c '%a' "$DATA_DIR/$f" 2>/dev/null)
		case "$fmode" in
			*[1-7])
				say "  $f: $fmode  <- READABLE BY OTHERS"
				problems=$((problems + 1))
				;;
			*) say "  $f: $fmode" ;;
		esac
	done
	if have_docker_socket; then
		say "docker socket: present"
	else
		say "docker socket: MISSING"
		problems=$((problems + 1))
	fi
	# Visibility. An unreleased mirror of the code that is public is not
	# protected by a secret scanner - a gitleaks config stops a secret being
	# pushed, and says nothing about who can read the code. This reads every
	# repository each forge exposes and fails when one of the estate's is
	# published.
	#
	# The checker is found beside this script, not in the current directory:
	# the audit's own copy - which is what the test runs - must not reach the
	# live forges, and must not depend on where it was run from.
	local vis_bun="${BUN143:-$(command -v bun 2>/dev/null)}"
	if [ -n "$vis_bun" ] && [ -f "$(dirname "$0")/check-repo-visibility.mjs" ]; then
		local vis_out
		vis_out=$("$vis_bun" "$(dirname "$0")/check-repo-visibility.mjs" 2>&1)
		local vis_rc=$?
		echo "$vis_out" | sed 's/^/  /'
		if [ "$vis_rc" -ne 0 ] && [ "$vis_rc" -ne 2 ]; then
			problems=$((problems + 1))
		fi
	fi
	# The milestones. The record of them is a record of a reading, and a
	# record that stops being true is worse than no record: it is read as
	# current. This is the check that notices when it stops being true.
	if [ -n "$vis_bun" ] && [ -f "$(dirname "$0")/check-milestones.mjs" ]; then
		local ms_out
		ms_out=$("$vis_bun" "$(dirname "$0")/check-milestones.mjs" 2>&1)
		local ms_rc=$?
		echo "$ms_out" | sed 's/^/  /'
		if [ "$ms_rc" -ne 0 ] && [ "$ms_rc" -ne 2 ]; then
			problems=$((problems + 1))
		fi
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
	return "$problems"
}

if [ "${1:-}" = "--check" ]; then
	report
	rc=$?
	if [ "$rc" -ne 0 ]; then
		say ""
		say "runner-boundary audit: $rc finding(s) - the machine does not match the repo"
	fi
	exit "$rc"
fi

if ! start_docker; then
	# The daemon does not need Docker - it runs the scheduled controls and serves
	# the gateway. Only the runners' container executor does. So this is a
	# warning, not a reason to leave the daemon down too.
	say "  (continuing: the daemon does not need Docker, the runners do)"
fi
install_runner_configs
ensure_ci_image
ensure_sandbox
register_controls
start_daemon
daemon_rc=$?
start_runners
sleep 12
report
rc=$?
# The restore exits non-zero when the daemon did not come up, whatever the
# report says about the rest of the machine. A restore that reports success
# and leaves the scheduler dead is the failure this script exists to prevent,
# and it cost two days of silent controls to find out.
if [ "$daemon_rc" -ne 0 ]; then
	say ""
	say "restore: the daemon did not come up - the controls will not run"
	exit 1
fi
exit "$rc"
