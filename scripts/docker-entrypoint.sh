#!/bin/sh
set -eu

# Railway and Docker volumes are often owned by root while the image runs as
# node. Prepare the data directory once, then drop privileges.
# The write probe avoids a recursive chown on every restart.
can_write() {
  su-exec node:node sh -c ': > "$1/.relay-write-probe" && rm -f "$1/.relay-write-probe"' _ "$1" 2>/dev/null
}

if [ "$(id -u)" = "0" ]; then
  database_path="${DATABASE_PATH:-/app/data/gateway.db}"
  data_dir="$(dirname "$database_path")"
  case "$data_dir" in
    /|.|/app|/usr|/etc|/var|/home) echo 'DATABASE_PATH must use a dedicated data directory' >&2; exit 1 ;;
  esac
  mkdir -p "$data_dir"
  if ! can_write "$data_dir"; then
    chown -R node:node "$data_dir" 2>/dev/null || true
  fi
  if ! can_write "$data_dir"; then
    echo "Data directory $data_dir is not writable by the node user." >&2
    echo 'Railway volumes are prepared automatically. For Docker, grant CHOWN or pre-own the volume.' >&2
    exit 1
  fi
  exec su-exec node:node "$@"
fi

exec "$@"
