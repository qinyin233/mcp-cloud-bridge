#!/usr/bin/env sh
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$PROJECT_ROOT/data"
. "$SCRIPT_DIR/instance.sh"

for name in cloudflared bridge; do
  require_identity "$name"
  if [ "$STATE" = stopped ]; then
    echo "$name is not running."
    continue
  fi
  child=$PID
  signature=$(cat "$DATA_DIR/$name.instance")
  kill "$child"
  sleep 1
  if [ "$(instance_signature "$name" "$child" || true)" = "$signature" ]; then
    kill -9 "$child"
  fi
  if [ "$(cat "$DATA_DIR/$name.pid")" = "$child" ] && [ "$(cat "$DATA_DIR/$name.instance")" = "$signature" ]; then
    rm -f "$DATA_DIR/$name.pid" "$DATA_DIR/$name.instance"
  fi
  echo "Stopped $name (PID $child)"
done
