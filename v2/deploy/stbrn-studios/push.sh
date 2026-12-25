#!/usr/bin/env bash
# Deploy a commit to stbrn-studios from a checkout with SSH access: push.sh [commit, default HEAD]
# The server runs exactly what is committed; its .env and everything outside src stay as they are.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
rev=$(git rev-parse --short "${1:-HEAD}")
host=${MAPR_HOST:-stbrn-studios}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$rev" v2/db v2/deploy v2/embedder v2/server v2/sources | tar -x -C "$tmp"
echo "$rev" > "$tmp/v2/REVISION"
# The files as they were stay in /data/mapr/src-before-<commit>.
ssh "$host" "test -e /data/mapr/src-before-$rev || sudo cp -a /data/mapr/src/v2 /data/mapr/src-before-$rev"
rsync -az --delete --exclude .env "$tmp/v2/" "$host:/data/mapr/src/v2/"
ssh "$host" 'bash /data/mapr/src/v2/deploy/stbrn-studios/deploy.sh'
