#!/bin/sh
# Publish the addon to Deno Deploy (the host that is not blocked by the video
# servers). Everything here is one command:
#   DENO_DEPLOY_TOKEN=ddo_xxx sh deploy/deno/deploy.sh
#
# Deno Deploy's existing app config expects src/main.js. Use a fresh upload
# tree outside the repository so the CLI cannot filter it through .gitignore.
set -eu
cd "$(dirname "$0")/../.."
if [ -z "${DENO_DEPLOY_TOKEN:-}" ]; then
  echo "DENO_DEPLOY_TOKEN is required" >&2
  exit 1
fi
UPLOAD_DIR=$(mktemp -d "${TMPDIR:-/tmp}/stardima-deno-upload.XXXXXX")
trap 'rm -rf "$UPLOAD_DIR"' EXIT HUP INT TERM
node src/build-worker.js
sh deploy/deno/prepare-upload.sh "$UPLOAD_DIR"
cd "$UPLOAD_DIR"
deno deploy --org albrall --app krtoon-zaman --prod --token "$DENO_DEPLOY_TOKEN" -y
