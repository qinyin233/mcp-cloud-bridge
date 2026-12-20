#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$PROJECT_ROOT/data"

for NAME in bridge cloudflared; do
  PID_FILE="$DATA_DIR/$NAME.pid"
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "$NAME: RUNNING (PID $(cat "$PID_FILE"))"
  else
    echo "$NAME: STOPPED"
  fi
done
