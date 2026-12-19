#!/bin/sh
# Starts the API, the worker and the CLI commands. The container starts as root only for this: the photo volume may
# be owned by root (for example when another container created it first), and the API, which runs as the
# unprivileged user tf, could then not save any upload. Whatever tf does not own is given to it, then root is dropped.
set -e
if [ "$(id -u)" = 0 ]; then
  dir="${STORAGE_DIR:-/data/storage}"
  mkdir -p "$dir"
  find "$dir" ! -user tf -exec chown tf:tf {} + || echo "warning: could not give $dir to user tf" >&2
  exec su-exec tf "$@"
fi
exec "$@"
