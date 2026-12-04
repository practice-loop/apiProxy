#!/bin/sh
set -eu

# Railway volumes start out owned by root. Prepare the data directory once,
# then run the gateway with the image's unprivileged node account.
if [ "$(id -u)" = "0" ]; then
  database_path="${DATABASE_PATH:-/app/data/gateway.db}"
  data_dir="$(dirname "$database_path")"
  case "$data_dir" in
    /|.|/app|/usr|/etc|/var|/home) echo 'DATABASE_PATH must use a dedicated data directory' >&2; exit 1 ;;
  esac
  mkdir -p "$data_dir"
  chown -R node:node "$data_dir"
  exec su-exec node:node "$@"
fi

exec "$@"
