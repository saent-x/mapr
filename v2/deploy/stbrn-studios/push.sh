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
# Whatever this replaces or removes on the server is kept in /data/mapr/replaced/<commit>.
rsync -az --delete --exclude .env --backup --backup-dir="/data/mapr/replaced/$rev" "$tmp/v2/" "$host:/data/mapr/src/v2/"
ssh "$host" 'bash /data/mapr/src/v2/deploy/stbrn-studios/deploy.sh'
