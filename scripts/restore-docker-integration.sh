#!/bin/bash
# Turn on Docker Desktop's WSL integration for this distro.
#
# Run this on WINDOWS (Git Bash, PowerShell, whatever) - it edits Docker
# Desktop's settings and restarts it.
#
#   bash scripts/restore-docker-integration.sh "<APPDATA>" [distro]
#
# The settings path is an ARGUMENT, not an environment variable, because a
# process started from another process does not always inherit the environment:
# on this machine `APPDATA` is present in the shell and absent in every child.
# An argument is passed.
#
# Why it has to be done by hand:
#
#   - The integration is what puts /var/run/docker.sock INSIDE this distro. With
#     it off, the forgejo runners cannot start, and the error they give names
#     `docker_host`, which is the wrong thing entirely.
#   - Docker Desktop rewrites settings-store.json on exit, so an edit made
#     while it is running is discarded. The order below is the one that works:
#     stop it gracefully, edit, start it.
#
# After this, /var/run/docker.sock appears in the distro in about five seconds.
set -euo pipefail

APPDATA_DIR="${1:-${APPDATA:-}}"
DISTRO="${2:-Ubuntu-24.04}"

if [ -z "$APPDATA_DIR" ]; then
	echo "restore-docker-integration: pass the Windows APPDATA path as the first argument" >&2
	exit 2
fi

SETTINGS="$APPDATA_DIR/Docker/settings-store.json"
DOCKER="${DOCKER:-docker}"

# The same directory in the form PowerShell understands. An MSYS bash sees
# /c/Users/... and a WSL bash sees /mnt/c/Users/...; PowerShell wants C:/....
WIN_APPDATA="$APPDATA_DIR"
case "$WIN_APPDATA" in
/c/*) WIN_APPDATA="C:/${WIN_APPDATA#/c/}" ;;
/mnt/c/*) WIN_APPDATA="C:/${WIN_APPDATA#/mnt/c/}" ;;
esac
WIN_SETTINGS="$WIN_APPDATA/Docker/settings-store.json"

if [ ! -f "$SETTINGS" ]; then
	echo "restore-docker-integration: no $SETTINGS" >&2
	exit 2
fi

echo "docker: stopping Docker Desktop (it rewrites its settings on exit)"
"$DOCKER" desktop stop >/dev/null 2>&1 || true
sleep 8

echo "docker: enabling the WSL integration for $DISTRO"
powershell -NoProfile -Command "
  \$p = '$WIN_SETTINGS';
  \$j = Get-Content -Raw \$p | ConvertFrom-Json;
  \$j.EnableIntegrationWithDefaultWslDistro = \$true;
  \$d = @(\$j.IntegratedWslDistros);
  if (\$d -notcontains '$DISTRO') { \$d += '$DISTRO' };
  \$j.IntegratedWslDistros = \$d;
  \$j | ConvertTo-Json -Depth 8 | Set-Content -NoNewline \$p;
" >/dev/null

grep -o '"EnableIntegrationWithDefaultWslDistro":[^,]*' "$SETTINGS" | sed 's/^/  /'
grep -A3 '"IntegratedWslDistros"' "$SETTINGS" | tr -d '\n ' | sed 's/^/  IntegratedWslDistros: /'
echo

echo "docker: starting Docker Desktop"
"$DOCKER" desktop start >/dev/null 2>&1 || true
sleep 30

echo "docker: waiting for the socket inside the distro"
for i in $(seq 1 24); do
	if wsl.exe -d "$DISTRO" -- test -S /var/run/docker.sock 2>/dev/null; then
		echo "  socket: present after ~$((i * 5))s"
		break
	fi
	sleep 5
done
wsl.exe -d "$DISTRO" -- docker version --format "  engine: {{.Server.Version}}" 2>&1 | head -1
