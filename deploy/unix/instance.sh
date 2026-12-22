# Sourced by the start, stop and status scripts. Do not trust a bare PID.
instance_signature() {
  # Use the full command, including the absolute project entry point, and process start time.
  identity=$(LC_ALL=C ps -ww -p "$2" -o lstart= -o command= 2>/dev/null) || return 1
  case "$1:$identity" in
    bridge:*"node --no-warnings=ExperimentalWarning $PROJECT_ROOT/src/server.mjs") ;;
    cloudflared:*"cloudflared tunnel --no-autoupdate --loglevel warn --config $PROJECT_ROOT/cloudflared/config.yml --protocol "*) ;;
    *) return 1 ;;
  esac
  printf '%s %s\n' "$2" "$identity"
}

instance_state() {
  STATE=stopped
  PID=''
  [ -f "$DATA_DIR/$1.pid" ] || return 0
  PID=$(cat "$DATA_DIR/$1.pid")
  case "$PID" in
    ''|*[!0-9]*|0*|1) STATE=unverified; return 0 ;;
  esac
  kill -0 "$PID" 2>/dev/null || return 0
  STATE=unverified
  [ -f "$DATA_DIR/$1.instance" ] || return 0
  current=$(instance_signature "$1" "$PID") || return 0
  [ "$current" = "$(cat "$DATA_DIR/$1.instance")" ] || return 0
  STATE=running
}

require_identity() {
  instance_state "$1"
  if [ "$STATE" = unverified ]; then
    echo "Unverified $1 process identity. Check the saved instance before continuing." >&2
    exit 1
  fi
}
