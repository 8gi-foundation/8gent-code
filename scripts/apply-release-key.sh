#!/usr/bin/env bash
# apply-release-key.sh - put the 8gent release PUBLIC key into the four copies that must match.
#
#   scripts/apply-release-key.sh <key.pub|base64-key>
#
# This is James's one step for the secret, and it never touches the secret: it takes
# only the public half - a minisign .pub file, or the raw base64 key line - and writes
# it into the four copies the estate keeps identical:
#
#   scripts/release-signing.pub       the key line, under the file's comment header
#   scripts/install.sh                EIGHT_SIGNING_KEY="<key>"
#   scripts/install.ps1               $EightSigningKey = '<key>'
#   packages/eight/self-update.ts     RELEASE_SIGNING_KEY = "<key>"
#
# The key is validated the way the verifiers accept it: base64, 42 bytes, first two
# bytes "Ed". Anything else is refused and nothing is written.
#
# Then the four copies are read back the way the tests read them, and the two parity
# tests run - the one in scripts/lib/install-sh.test.ts and the one in
# packages/eight/self-update.test.ts, each by name. They are what prove the four
# copies agree.
# If one of them fails, the four copies are put back as they were - a half-written key
# is worse than no key - and the script exits non-zero, naming the test that failed.
#
# Finally it prints the commit command. It does not commit and it does not push.
#
# Options:
#   --root DIR   the tree to edit (default: the repository this script lives in)
set -euo pipefail

# BUN overrides the bun binary, the way MINISIGN overrides minisign in
# scripts/release-sign.sh. The parity tests are run with it.
BUN="${BUN:-bun}"

ROOT=""
KEYARG=""

usage() {
	cat <<'EOF'
usage: apply-release-key.sh [--root DIR] <key.pub|base64-key>

  <key.pub>       a minisign public key file
  <base64-key>    the base64 key line on its own
  --root DIR      the tree to edit (default: this repository)
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
	--root)
		[ $# -ge 2 ] || { echo "apply-release-key.sh: --root needs a directory" >&2; exit 2; }
		ROOT="$2"
		shift 2
		;;
	--root=*)
		ROOT="${1#--root=}"
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	-*)
		echo "apply-release-key.sh: unknown option: $1" >&2
		usage >&2
		exit 2
		;;
	*)
		[ -z "$KEYARG" ] || { echo "apply-release-key.sh: one key only" >&2; exit 2; }
		KEYARG="$1"
		shift
		;;
	esac
done

[ -n "$KEYARG" ] || {
	echo "apply-release-key.sh: no key given" >&2
	usage >&2
	exit 2
}

HERE="$(cd "$(dirname "$0")" && pwd)"
[ -n "$ROOT" ] || ROOT="$(dirname "$HERE")"
[ -d "$ROOT" ] || { echo "apply-release-key.sh: no such tree: $ROOT" >&2; exit 2; }

WORK="$(mktemp -d)"
BACKED_UP=0
APPLIED=0

# ---- the key: only the public half, from a .pub file or given as the base64 line
KEY=""
KEY_ARG="$KEYARG"
if [ -f "$KEYARG" ]; then
	# A minisign .pub file is an "untrusted comment:" line and the base64 key line.
	KEY="$(awk '
		/^[[:space:]]*#/ { next }
		/^[[:space:]]*untrusted comment:/ { next }
		NF == 0 { next }
		{ gsub(/[[:space:]]/, ""); print; exit }
	' "$KEYARG")"
else
	# The raw base64 key line. It may contain "/" (the base64 alphabet has it), so
	# it is only called a missing file once it has failed to be a key.
	KEY="$(printf '%s' "$KEYARG" | tr -d '[:space:]')"
fi

# base64 with the standard alphabet, at most two padding characters at the end.
if ! printf '%s' "$KEY" | grep -Eq '^[A-Za-z0-9+/]+={0,2}$'; then
	if [ -f "$KEY_ARG" ]; then
		echo "apply-release-key.sh: no base64 key line in $KEY_ARG" >&2
	elif case "$KEY_ARG" in */* | *.pub) true ;; *) false ;; esac; then
		echo "apply-release-key.sh: no such file: $KEY_ARG" >&2
	else
		echo "apply-release-key.sh: the key is not base64" >&2
	fi
	exit 1
fi

decode_b64() {
	# decode_b64 FILE -> the decoded bytes on stdout
	if base64 -d </dev/null >/dev/null 2>&1; then
		base64 -d <"$1"
	elif base64 -D </dev/null >/dev/null 2>&1; then
		base64 -D <"$1"
	else
		openssl base64 -d -A -in "$1"
	fi
}

printf '%s' "$KEY" >"$WORK/key"
if ! decode_b64 "$WORK/key" >"$WORK/raw" 2>/dev/null; then
	echo "apply-release-key.sh: the key does not decode as base64" >&2
	exit 1
fi
KEY_SIZE="$(wc -c <"$WORK/raw" | tr -d '[:space:]')"
if [ "$KEY_SIZE" != "42" ]; then
	if [ -f "$KEY_ARG" ]; then
		echo "apply-release-key.sh: the key in $KEY_ARG decodes to ${KEY_SIZE} bytes, not 42" >&2
	else
		echo "apply-release-key.sh: the key decodes to ${KEY_SIZE} bytes, not 42" >&2
	fi
	exit 1
fi
KEY_ALG="$(head -c 2 "$WORK/raw")"
if [ "$KEY_ALG" != "Ed" ]; then
	echo "apply-release-key.sh: the key does not start with the Ed algorithm bytes" >&2
	exit 1
fi
# One canonical spelling of the key: the base64 of the 42 bytes themselves.
KEY="$(base64 <"$WORK/raw" | tr -d '[:space:]')"

# ---- the four copies
PUB="$ROOT/scripts/release-signing.pub"
SH="$ROOT/scripts/install.sh"
PS1="$ROOT/scripts/install.ps1"
TS="$ROOT/packages/eight/self-update.ts"
for f in "$PUB" "$SH" "$PS1" "$TS"; do
	[ -f "$f" ] || { echo "apply-release-key.sh: no such file: $f" >&2; exit 1; }
done

# Each anchor must be there and must hold a quoted value: the script fills that
# value in, it does not guess at a shape it does not know.
grep -qE '^EIGHT_SIGNING_KEY="[^"]*"' "$SH" || {
	echo "apply-release-key.sh: $SH has no EIGHT_SIGNING_KEY=\"...\" line" >&2
	exit 1
}
grep -qE "^\\\$EightSigningKey = '[^']*'" "$PS1" || {
	echo "apply-release-key.sh: $PS1 has no \$EightSigningKey = '...' line" >&2
	exit 1
}
grep -qE '^export const RELEASE_SIGNING_KEY = "[^"]*"' "$TS" || {
	echo "apply-release-key.sh: $TS has no RELEASE_SIGNING_KEY = \"...\" line" >&2
	exit 1
}

# Snapshot the four files: until the parity tests pass, the tree must not be left
# holding a key in some copies and not in others.
i=0
for f in "$PUB" "$SH" "$PS1" "$TS"; do
	i=$((i + 1))
	cp -p "$f" "$WORK/backup.$i"
done
BACKED_UP=1

restore() {
	i=0
	for f in "$PUB" "$SH" "$PS1" "$TS"; do
		i=$((i + 1))
		cat "$WORK/backup.$i" >"$f"
	done
}

cleanup() {
	rc=$?
	if [ "$BACKED_UP" = 1 ] && [ "$APPLIED" != 1 ]; then
		restore
	fi
	rm -rf "$WORK"
	exit $rc
}
trap cleanup EXIT

DQ='"'
SQ="'"

# 1. the public key file: the comment header stays, the key line goes under it.
#    The file must hold exactly one non-comment line, because that is how
#    scripts/release-sign.sh and the parity tests read the key out of it.
awk -v key="$KEY" '
	/^[[:space:]]*#/ { print; next }
	{ next }
	END { print key }
' "$PUB" >"$WORK/pub.new"
cat "$WORK/pub.new" >"$PUB"

# 2. the shell installer: the quoted value of EIGHT_SIGNING_KEY.
awk -v key="$KEY" -v q="$DQ" '
	/^EIGHT_SIGNING_KEY=/ && !done {
		line = $0
		sub(q "[^" q "]*" q, q key q, line)
		print line
		done = 1
		next
	}
	{ print }
' "$SH" >"$WORK/sh.new"
cat "$WORK/sh.new" >"$SH"

# 3. the PowerShell installer: the quoted value of $EightSigningKey.
awk -v key="$KEY" -v q="$SQ" '
	/^\$EightSigningKey = / && !done {
		line = $0
		sub(q "[^" q "]*" q, q key q, line)
		print line
		done = 1
		next
	}
	{ print }
' "$PS1" >"$WORK/ps1.new"
cat "$WORK/ps1.new" >"$PS1"

# 4. the TypeScript updater: the quoted value of RELEASE_SIGNING_KEY.
awk -v key="$KEY" -v q="$DQ" '
	/^export const RELEASE_SIGNING_KEY = / && !done {
		line = $0
		sub(q "[^" q "]*" q, q key q, line)
		print line
		done = 1
		next
	}
	{ print }
' "$TS" >"$WORK/ts.new"
cat "$WORK/ts.new" >"$TS"

# ---- the four copies, read back the way the tests read them
pub_key="$(grep -v '^#' "$PUB" | tr -d '[:space:]')"
sh_key="$(sed -n 's/^EIGHT_SIGNING_KEY="\([^"]*\)".*/\1/p' "$SH")"
ps1_key="$(sed -n "s/^\\\$EightSigningKey = '\\([^']*\\)'.*/\\1/p" "$PS1")"
ts_key="$(sed -n 's/^export const RELEASE_SIGNING_KEY = "\([^"]*\)".*/\1/p' "$TS")"
for pair in "scripts/release-signing.pub:$pub_key" "scripts/install.sh:$sh_key" \
	"scripts/install.ps1:$ps1_key" "packages/eight/self-update.ts:$ts_key"; do
	name="${pair%%:*}"
	got="${pair#*:}"
	if [ "$got" != "$KEY" ]; then
		echo "apply-release-key.sh: $name does not carry the key; the four copies were put back" >&2
		exit 1
	fi
done

# ---- the parity tests: the four copies must be identical after the write
#
# Only the parity test in each file runs, by name. The whole file is a different
# question, and a failure anywhere else in it would roll back a key that is
# perfectly good - the failure would say nothing about the four copies.
while read -r t filter; do
	[ -n "$t" ] || continue
	if [ ! -f "$ROOT/$t" ]; then
		echo "apply-release-key.sh: note: $t is not in this tree; that parity test was not run"
		continue
	fi
	log="$WORK/parity.$(basename "$t").log"
	if ! (cd "$ROOT" && "$BUN" test "$t" -t "$filter") >"$log" 2>&1; then
		echo "apply-release-key.sh: the parity test ${t} failed; the four copies were put back" >&2
		grep '^(fail)' "$log" | sed 's/^/  /' >&2 || true
		exit 1
	fi
done <<'PARITY'
scripts/lib/install-sh.test.ts	the embedded signing keys match
packages/eight/self-update.test.ts	the embedded release signing key matches
PARITY
APPLIED=1

echo "the release public key is in all four copies:"
echo "  scripts/release-signing.pub"
echo "  scripts/install.sh"
echo "  scripts/install.ps1"
echo "  packages/eight/self-update.ts"
echo
echo "to commit it:"
echo "  git add scripts/release-signing.pub scripts/install.sh scripts/install.ps1 packages/eight/self-update.ts"
echo "  git commit -m \"chore(release): embed the 8gent release signing key\""
