#!/usr/bin/env bash
# release-sign.sh - sign a release's SHA256SUMS with the release key (#3981).
#
#   release-sign.sh <SHA256SUMS> <tag>
#
# Writes <SHA256SUMS>.minisig next to it and verifies it against the public
# key in scripts/release-signing.pub, the key the installers and self-update
# embed, so a secret that does not match what clients trust fails here.
#
#   MINISIGN_SECRET_KEY set              sign, then verify          -> exit 0
#   unset, release-signing.pub empty     no release key: refuse     -> exit 1
#   unset, release-signing.pub has a key clients would refuse       -> exit 1
#
# A release is never published unsigned. The clients refuse checksums no pinned
# key can verify, so an unsigned release is one that nothing installs: the first
# two cases are one refusal, and the script says which one it met.
#
# MINISIGN overrides the minisign binary. The secret key only ever lives in a
# 0600 file under a private temp dir, removed on exit.
set -euo pipefail

MINISIGN="${MINISIGN:-minisign}"
SUMS="${1:?SHA256SUMS path}"
TAG="${2:?tag}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PUB="$(grep -v '^#' "$HERE/release-signing.pub" | tr -d '[:space:]')"

if [ -z "${MINISIGN_SECRET_KEY:-}" ]; then
	if [ -n "$PUB" ]; then
		echo "::error::scripts/release-signing.pub holds a release key but the MINISIGN_SECRET_KEY secret is not set; installers would refuse this release's unsigned SHA256SUMS." >&2
		exit 1
	fi
	echo "::error::no release signing key yet (scripts/release-signing.pub is empty and MINISIGN_SECRET_KEY is unset); ${TAG} cannot be published unsigned - every client refuses checksums no pinned key can verify. Create the key, put its public half in scripts/release-signing.pub, and re-run." >&2
	exit 1
fi
if [ -z "$PUB" ]; then
	echo "::error::MINISIGN_SECRET_KEY is set but scripts/release-signing.pub is empty; add the public key there (and to the installers and self-update) first." >&2
	exit 1
fi

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
umask 077
printf '%s\n' "$MINISIGN_SECRET_KEY" > "$dir/release.key"
"$MINISIGN" -S -s "$dir/release.key" -m "$SUMS" -x "$SUMS.minisig" -t "8gent ${TAG} SHA256SUMS" </dev/null
"$MINISIGN" -V -q -m "$SUMS" -x "$SUMS.minisig" -P "$PUB"
echo "signed ${SUMS} for ${TAG}; signature verifies against scripts/release-signing.pub"
