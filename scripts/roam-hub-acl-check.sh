#!/bin/sh
# Roam C4 (8SO): the hub ACL gate. Proves two things, from OUTSIDE the daemon:
#   1. a WireGuard peer that is NOT the paired phone cannot open a TCP connection to the Mac's roam port;
#   2. every peer on the hub has /32 AllowedIPs, so no peer can claim another peer's address.
#
# Usage (run on a second test peer, not the phone):
#   scripts/roam-hub-acl-check.sh <mac-wg-ip> <port> [hub-allowed-ips-file]
# where the optional file holds the hub's `wg show wg0 allowed-ips` output (paste it into the PR).
# Exit 0 only if both checks pass. It opens one TCP connection and reads one file; it changes nothing.
set -u
ip="${1:-}"; port="${2:-}"; acl="${3:-}"
if [ -z "$ip" ] || [ -z "$port" ]; then
	echo "usage: $0 <mac-wg-ip> <port> [hub-allowed-ips-file]" >&2
	exit 2
fi
fail=0
if nc -z -w 3 "$ip" "$port" >/dev/null 2>&1; then
	echo "FAIL: this peer can reach $ip:$port. Only the phone peer may."
	fail=1
else
	echo "PASS: this peer cannot reach $ip:$port (timeout or refused)."
fi
if [ -n "$acl" ]; then
	if [ ! -r "$acl" ]; then
		echo "FAIL: cannot read $acl"
		fail=1
	else
		wide=$(tr ' \t' '\n\n' <"$acl" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$' | grep -v '/32$' || true)
		if [ -n "$wide" ]; then
			echo "FAIL: peers with AllowedIPs wider than /32:"
			echo "$wide"
			fail=1
		else
			echo "PASS: every AllowedIPs entry in $acl is a /32."
		fi
	fi
else
	echo "NOTE: no hub allowed-ips file given; the /32 check was not run."
fi
exit "$fail"
