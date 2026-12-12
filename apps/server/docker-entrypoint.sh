#!/bin/sh
set -e

STORAGE_DIR="${STORAGE_PATH:-/app/data/storage}"

# Volumes written by earlier images are root-owned: repair ownership once, then
# drop to the node user for good.
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$STORAGE_DIR"
  if [ "$(stat -c %U "$STORAGE_DIR")" != "node" ]; then
    chown -R node:node "$STORAGE_DIR"
  fi
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

echo "Running as uid $(id -u)"

echo "Running database migrations..."
node dist/scripts/migrate.mjs

echo "Starting server..."
exec node dist/src/index.mjs
