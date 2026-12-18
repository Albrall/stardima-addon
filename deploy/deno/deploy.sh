#!/bin/sh
# Publish the addon to Deno Deploy (the host that is not blocked by the video
# servers). Everything here is one command:
#   DENO_DEPLOY_TOKEN=ddo_xxx sh deploy/deno/deploy.sh
#
# Deno Deploy's existing app config expects src/main.js. Build a clean upload
# tree with that entrypoint plus the two sibling bundles it imports.
set -e
cd "$(dirname "$0")/../.."
node src/build-worker.js
# Do not use a dot-directory here: Deno Deploy ignores hidden upload roots.
rm -rf deno-upload
mkdir -p deno-upload/src
cp worker-addon.js deno-upload/
node src/build-relay.js deno-upload/relay-addon.js
cp deploy/deno/main.js deno-upload/src/main.js
cd deno-upload
exec deno deploy --org albrall --app krtoon-zaman --prod --token "$DENO_DEPLOY_TOKEN" -y
