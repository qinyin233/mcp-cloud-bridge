#!/usr/bin/env sh
set -eu
umask 077
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$PROJECT_ROOT/data"
CF_CFG="$PROJECT_ROOT/cloudflared/config.yml"
TUNNEL_NAME="${TUNNEL_NAME:-dot-bridge}"
PROTOCOL="${CF_PROTOCOL:-http2}"
. "$SCRIPT_DIR/instance.sh"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Node.js 22.22.1 or later is required on PATH." >&2
  exit 1
fi
if [ -f "$CF_CFG" ]; then
  CF_BIN="$PROJECT_ROOT/bin/cloudflared"
  if [ ! -x "$CF_BIN" ]; then
    CF_BIN="$(command -v cloudflared || true)"
  fi
  if [ -z "$CF_BIN" ]; then
    echo "cloudflared binary not found in bin/ or PATH." >&2
    exit 1
  fi
fi
case "${DOT_BRIDGE_CONFIG:-}" in
  ''|/*) ;;
  *) export DOT_BRIDGE_CONFIG="$PWD/$DOT_BRIDGE_CONFIG" ;;
esac
"$NODE_BIN" --no-warnings=ExperimentalWarning "$PROJECT_ROOT/deploy/prepare.mjs"
cd "$PROJECT_ROOT"

start_instance() {
  name=$1
  delay=$2
  shift 2
  require_identity "$name"
  if [ "$STATE" = running ]; then
    echo "$name already running (PID $PID)"
    return
  fi
  nohup "$@" >"$DATA_DIR/$name.out.log" 2>"$DATA_DIR/$name.err.log" </dev/null &
  child=$!
  sleep "$delay"
  if ! signature=$(instance_signature "$name" "$child"); then
    echo "$name failed to start or identity could not be verified. Check $DATA_DIR/$name.err.log" >&2
    exit 1
  fi
  printf '%s\n' "$signature" >"$DATA_DIR/$name.instance"
  printf '%s\n' "$child" >"$DATA_DIR/$name.pid"
  echo "$name started (PID $child)"
}

start_instance bridge 1 "$NODE_BIN" --no-warnings=ExperimentalWarning "$PROJECT_ROOT/src/server.mjs"
if [ ! -f "$CF_CFG" ]; then
  echo "Skipping cloudflared because $CF_CFG was not found."
  exit 0
fi
start_instance cloudflared 2 "$CF_BIN" tunnel --no-autoupdate --loglevel warn \
  --config "$CF_CFG" --protocol "$PROTOCOL" run "$TUNNEL_NAME"
