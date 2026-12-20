#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$PROJECT_ROOT/data"

stop_pid() {
  NAME="$1"
  PID_FILE="$DATA_DIR/$NAME.pid"
  if [ -f "$PID_FILE" ]; then
    PID="$(cat "$PID_FILE")"
    if kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null || true
      sleep 1
      kill -9 "$PID" 2>/dev/null || true
      echo "Stopped $NAME (PID $PID)"
    else
      echo "Removed stale $NAME pid file (PID $PID)"
    fi
    rm -f "$PID_FILE"
  else
    echo "$NAME is not running."
  fi
}

stop_pid cloudflared
stop_pid bridge
