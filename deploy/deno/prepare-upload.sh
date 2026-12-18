#!/bin/sh
# Assemble the Deno Deploy upload tree in an explicit directory. Callers should
# place that directory outside the repository so .gitignore cannot hide it.
set -eu
if [ "$#" -ne 1 ]; then
  echo "Usage: sh deploy/deno/prepare-upload.sh <upload-directory>" >&2
  exit 2
fi
ROOT=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
UPLOAD_DIR=$1
mkdir -p "$UPLOAD_DIR/src"
UPLOAD_DIR=$(CDPATH= cd "$UPLOAD_DIR" && pwd)

if [ ! -f "$ROOT/worker-addon.js" ]; then
  echo "worker-addon.js is missing; build the Worker bundle first" >&2
  exit 1
fi
cp "$ROOT/worker-addon.js" "$UPLOAD_DIR/worker-addon.js"
node "$ROOT/src/build-relay.js" "$UPLOAD_DIR/relay-addon.js"
cp "$ROOT/deploy/deno/main.js" "$UPLOAD_DIR/src/main.js"

test -f "$UPLOAD_DIR/src/main.js"
test -f "$UPLOAD_DIR/worker-addon.js"
test -f "$UPLOAD_DIR/relay-addon.js"
