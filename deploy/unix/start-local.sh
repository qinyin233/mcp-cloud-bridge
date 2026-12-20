#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$PROJECT_ROOT/data"
CF_CFG="$PROJECT_ROOT/cloudflared/config.yml"
TUNNEL_NAME="${TUNNEL_NAME:-mcp-cloud-bridge}"
PROTOCOL="${CF_PROTOCOL:-http2}"

mkdir -p "$DATA_DIR"

start_bridge() {
  if [ -f "$DATA_DIR/bridge.pid" ] && kill -0 "$(cat "$DATA_DIR/bridge.pid")" 2>/dev/null; then
    echo "mcp-cloud-bridge already running (PID $(cat "$DATA_DIR/bridge.pid"))"
    return
  fi
  (cd "$PROJECT_ROOT" && nohup node --no-warnings=ExperimentalWarning src/server.mjs \
    >"$DATA_DIR/bridge.out.log" 2>"$DATA_DIR/bridge.err.log" </dev/null & echo $! >"$DATA_DIR/bridge.pid")
  sleep 1
  if kill -0 "$(cat "$DATA_DIR/bridge.pid")" 2>/dev/null; then
    echo "mcp-cloud-bridge started (PID $(cat "$DATA_DIR/bridge.pid"))"
  else
    echo "mcp-cloud-bridge failed to start. Check $DATA_DIR/bridge.err.log" >&2
    exit 1
  fi
}

start_cloudflared() {
  if [ ! -f "$CF_CFG" ]; then
    echo "Skipping cloudflared: $CF_CFG not found (bridge running locally)."
    return
  fi
  CF_BIN="$PROJECT_ROOT/bin/cloudflared"
  if [ ! -x "$CF_BIN" ]; then
    CF_BIN="$(command -v cloudflared || true)"
  fi
  if [ -z "$CF_BIN" ]; then
    echo "cloudflared binary not found in bin/ or PATH." >&2
    exit 1
  fi
  if [ -f "$DATA_DIR/cloudflared.pid" ] && kill -0 "$(cat "$DATA_DIR/cloudflared.pid")" 2>/dev/null; then
    echo "cloudflared already running (PID $(cat "$DATA_DIR/cloudflared.pid"))"
    return
  fi
  (cd "$PROJECT_ROOT" && nohup "$CF_BIN" tunnel --no-autoupdate --loglevel warn \
    --config "$CF_CFG" --protocol "$PROTOCOL" run "$TUNNEL_NAME" \
    >"$DATA_DIR/cloudflared.out.log" 2>"$DATA_DIR/cloudflared.err.log" </dev/null & echo $! >"$DATA_DIR/cloudflared.pid")
  sleep 2
  if kill -0 "$(cat "$DATA_DIR/cloudflared.pid")" 2>/dev/null; then
    echo "cloudflared started (PID $(cat "$DATA_DIR/cloudflared.pid"), tunnel=$TUNNEL_NAME)"
  else
    echo "cloudflared failed to start. Check $DATA_DIR/cloudflared.err.log" >&2
    exit 1
  fi
}

start_bridge
start_cloudflared
