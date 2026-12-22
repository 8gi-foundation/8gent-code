#!/bin/bash
# Run one governance control inside an unprivileged sandbox.
#
# Why this exists
# ---------------
# The controls run on the daemon's scheduler, and the daemon runs as the same
# operating-system user that holds the factory's secrets. Measured on this
# box, a control-shaped process can read all of:
#
#   ~/.8gent/daemon.token        the daemon's own token
#   ~/.8gent/auth-proxy.json     the provider proxy's credentials
#   ~/.8gent/daemon.json         the daemon's own configuration
#   ~/runner-ship/.runner        the Forgejo runner's registration secret
#   ~/forgejo/runner/.runner     the public runner's registration secret
#
# File modes do not help: the controls are the same user, so `600` is no
# obstacle. The only thing that helps is a filesystem the control cannot
# reach, and the only way to get one without root is a user namespace.
#
# `bwrap` creates a user namespace, so the control runs as an unprivileged
# user in a filesystem built from an explicit bind list. The toolchain, the
# tree and the evidence directory are in it. The rest of the data dir is not.
#
# The runner's registration secret is the sharpest edge here: anyone who can
# read a `.runner` file can register as that runner on the Forgejo instance
# and take its jobs. That secret is now outside the sandbox, so a compromised
# dependency in a control's own test suite cannot reach it.
#
# What this does NOT do
# ---------------------
# It does not make the repo's own code trusted. The command and the recorder
# both come from the working tree, so a malicious COMMIT can still do anything
# inside the sandbox - including writing a false verdict. What it removes is
# the escalation: from "a bad dependency in a control's test suite" to "the
# factory's keys and the forge's runner secrets".
#
# Usage
# -----
#   bash scripts/run-control.sh <controlId> <command>
#
# Exit codes
# ----------
#   the control's own exit code, unchanged
#   2  usage error
#   4  the sandbox could not be built - the control did not run, which is
#      never a pass
set -u

CONTROL_ID="${1:-}"
shift || true
COMMAND="$*"

if [ -z "$CONTROL_ID" ] || [ -z "$COMMAND" ]; then
	echo "[control] usage: run-control.sh <controlId> <command>" >&2
	exit 2
fi

DATA_DIR="${EIGHT_DATA_DIR:-$HOME/.8gent}"
TREE="${EIGHT_CONTROL_TREE:-$HOME/wide}"
BWRAP="${EIGHT_BWRAP:-$HOME/.8gent/bin/bwrap}"
EVIDENCE_DIR="$DATA_DIR/controls"

if [ ! -x "$BWRAP" ]; then
	echo "[control] $BWRAP is missing, so the control cannot be sandboxed and must not run" >&2
	echo "[control] run scripts/restore-local-services.sh to take it out of the CI image" >&2
	exit 4
fi
if [ ! -d "$TREE" ]; then
	echo "[control] the tree $TREE is missing" >&2
	exit 4
fi
if ! mkdir -p "$EVIDENCE_DIR" 2>/dev/null; then
	echo "[control] cannot write the evidence directory $EVIDENCE_DIR" >&2
	exit 4
fi

# The bun the controls run under. Its directory is bound in; the runtime is
# a single binary plus its install, and the tree's own node_modules is
# already there because the tree is bound.
BUN_BIN="$(command -v bun || true)"
BUN_DIR=""
if [ -n "$BUN_BIN" ]; then
	BUN_DIR="$(dirname "$(readlink -f "$BUN_BIN")")"
fi

# Build the bind list from what is actually on this machine. A bind whose
# source does not exist is a hard error in bwrap, and a machine without
# /lib64 would otherwise fail every control for a reason that has nothing to
# do with the control.
BINDS=()
for dir in /usr /bin /lib /lib64 /lib32 /etc; do
	[ -d "$dir" ] && BINDS+=(--ro-bind "$dir" "$dir")
done
BINDS+=(--ro-bind "$TREE" /src)
[ -n "$BUN_DIR" ] && BINDS+=(--ro-bind "$BUN_DIR" /bun)
# The evidence directory, read-write, and the job file beside it. The data
# dir itself is NOT bound: that is where the daemon's token and its provider
# credentials live.
BINDS+=(--tmpfs /evidence --bind "$EVIDENCE_DIR" /evidence/controls)
[ -f "$DATA_DIR/cron.json" ] && BINDS+=(--ro-bind "$DATA_DIR/cron.json" /evidence/cron.json)

exec "$BWRAP" \
	--unshare-user --unshare-pid --unshare-net --unshare-ipc --unshare-uts \
	--die-with-parent \
	"${BINDS[@]}" \
	--tmpfs /tmp --dev /dev --proc /proc --chdir /src \
	--setenv PATH "/bun:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
	--setenv HOME /tmp \
	--setenv EIGHT_DATA_DIR /evidence \
	--setenv EIGHT_CONTROL_TREE "$TREE" \
	--setenv EIGHT_CONTROL_ID "$CONTROL_ID" \
	--setenv EIGHT_CONTROL_COMMAND "$COMMAND" \
	-- /bin/sh -c '
		# The control runs in a subshell, so a control that calls `exit` ends
		# its own shell and not this one. Otherwise the recorder below would
		# never run, and a control that failed would leave no evidence - which
		# is the failure this whole arrangement exists to remove.
		( eval "$EIGHT_CONTROL_COMMAND" )
		__exit_code=$?
		node scripts/control-evidence.mjs --record "$EIGHT_CONTROL_ID" --exit "$__exit_code"
		exit "$__exit_code"
	'
