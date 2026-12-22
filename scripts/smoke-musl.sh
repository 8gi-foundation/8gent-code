#!/bin/sh
# Smoke-test a musl Linux build on the libc it targets.
#
# Run it INSIDE Alpine, not on the build host: the artifact's interpreter is
# /lib/ld-musl-x86_64.so.1, which a glibc machine does not have, and it needs
# libstdc++.so.6 beside it. Measured on the real artifact (2026-12-12) -
# glibc host: "No such file or directory"; stock Alpine: cannot load
# libstdc++.so.6, __once_proxy fails to relocate, exit 127; Alpine +
# libstdc++: all three checks pass.
#
# The memory checks in smoke-compiled.sh are deliberately absent: they need a
# musl-built better-sqlite3, which is a native-module build, not this check.
#
#   docker run --rm -v "$PWD:/w" -w /w alpine:3 \
#     sh -c 'apk add --no-cache libstdc++ >/dev/null && sh /w/scripts/smoke-musl.sh /w/bins/8gent-linux-musl-x64'
set -u

BIN="${1:?usage: smoke-musl.sh <path-to-musl-8gent>}"
[ -x "$BIN" ] || { echo "not executable: $BIN" >&2; exit 2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Output goes to a file, never "$(...)": a descendant that outlives the timeout
# would keep the pipe open and block the capture (the reason smoke-compiled.sh
# does the same, #4011).
fail=0
check() {
	name="$1" expect="$2" out="$3"
	if grep -q -- "$expect" "$out"; then
		echo "PASS  $name"
	else
		echo "FAIL  $name"
		tail -5 "$out" | sed 's/^/      /'
		fail=1
	fi
}

V="$TMP/version"; timeout 30 "$BIN" --version >"$V" 2>&1
check "--version" "8gent Code v" "$V"

R="$TMP/rpc"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"__smoke__"}' \
	| timeout 30 "$BIN" rpc >"$R" 2>&1
check "rpc answers JSON-RPC" '"jsonrpc":"2.0"' "$R"

M="$TMP/mcp"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}' \
	| timeout 30 "$BIN" mcp-server >"$M" 2>&1
check "mcp-server initialize" '"serverInfo"' "$M"

[ "$fail" = 0 ] || exit 1
echo "musl smoke: 3/3 on $(uname -m), libc $(ldd --version 2>&1 | head -1)"
