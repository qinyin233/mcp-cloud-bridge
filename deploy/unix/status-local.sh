#!/usr/bin/env sh
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$PROJECT_ROOT/data"
. "$SCRIPT_DIR/instance.sh"

for name in bridge cloudflared; do
  instance_state "$name"
  case "$STATE" in
    running) echo "$name RUNNING (PID $PID)" ;;
    unverified) echo "$name UNVERIFIED. Check instance identity." ;;
    *) echo "$name STOPPED" ;;
  esac
done
