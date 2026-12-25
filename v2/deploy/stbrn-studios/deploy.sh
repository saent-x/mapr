#!/usr/bin/env bash
# Start or update MAPR on stbrn-studios. Run on the server from this folder: bash deploy.sh
# (from a checkout elsewhere, push.sh copies the committed code over and runs this).
# Safe to run again. Prints no secrets. Everything lives under /data/mapr.
set -euo pipefail
cd "$(dirname "$0")"
D=/data/mapr
G=$D/models/geonames/gazetteer.tsv.gz
W=$D/models/writer/gemma-4-E4B_q4_0-it.gguf
WRITER_URL=https://huggingface.co/google/gemma-4-E4B-it-qat-q4_0-gguf/resolve/4b4a2c1d584be7264f87aac328a1bc739ce81b6c/gemma-4-E4B_q4_0-it.gguf
WRITER_SHA256=676c35070db6dbe52f93e9c864ee0fba4eddea94b9c875d9cb10daff453fbaee

GIT_COMMIT=$(cat ../../REVISION 2>/dev/null || git rev-parse --short HEAD 2>/dev/null || echo unknown)
export GIT_COMMIT
echo "deploying $GIT_COMMIT"
[ -f .env ] || cp .env.example .env

# --- Folders and secrets. The containers run as 50999 (db, ingestor, tunnel) and 10001 (models).
sudo install -d -o 50999 -g 50999 -m 700 $D/backups
sudo install -d -o 10001 -g 10001 $D/models $D/models/writer
# The Worker's token for our API: created once.
if ! sudo test -f $D/secrets/api_token; then
  sudo sh -c "umask 077; openssl rand -hex 32 | tr -d '\n' > $D/secrets/api_token"
fi
for s in api_token pg_password cf_api_token tunnel_token; do
  sudo test -f $D/secrets/$s || sudo touch $D/secrets/$s # empty until you paste one in, never through chat
  sudo chown 50999:50999 $D/secrets/$s
  sudo chmod 400 $D/secrets/$s
done
if sudo test -s $D/secrets/tunnel_token; then export COMPOSE_PROFILES=tunnel; else echo "no tunnel token yet: tunnel not started"; fi

# --- Images and models
df -h / /data | sed 's/^/before: /'
docker compose build --quiet ingestor embedder
docker compose pull --quiet db writer tunnel 2>&1 | tail -3
embedder() { docker compose run --rm --no-deps -T "$@"; }

if ! embedder embedder python -m mapr_embedder.download >/dev/null 2>&1; then
  echo "fetching the embedding and name models"
  embedder -e HF_HUB_OFFLINE=0 embedder python -m mapr_embedder.download 2>&1 | tail -2
fi
# GeoNames gazetteer (CC BY 4.0): a ~400 MB download, deleted after the build. Rebuilt when the
# build's VERSION changes, or after: sudo rm /data/mapr/models/geonames/gazetteer.tsv.gz
want=$(embedder embedder python -m mapr_embedder.geo.build --version | tail -1)
have=$(sudo cat "$G.version" 2>/dev/null || true)
if ! sudo test -s "$G" || [ "$want" != "$have" ]; then
  echo "building gazetteer version $want (had: ${have:-none})"
  embedder embedder python -m mapr_embedder.geo.build --download /models/geonames --out /models/geonames/gazetteer.tsv.gz
fi
if ! sudo test -s "$W"; then
  echo "fetching the writer's model (5.2 GB)"
  sudo curl -fsSL --retry 5 -C - -o "$W.part" "$WRITER_URL"
  echo "$WRITER_SHA256  $W.part" | sudo sha256sum -c --quiet
  sudo mv "$W.part" "$W"
fi

# --- Database: a full dump first if there is a migration to apply
docker compose up -d --wait db backup
applied=$(docker compose exec -T db psql -U mapr -d mapr -Atc 'SELECT name FROM mapr_migrations' 2>/dev/null || true)
pending=$(cd ../../db/migrations && ls ./*.sql | sed 's|^\./||' | grep -v '^0001_' | grep -vxF "${applied:-none}" || true)
if [ -n "$pending" ]; then
  echo "migrations to apply: ${pending//$'\n'/ }"
  if [ -n "$applied" ]; then docker compose exec -T backup bash /backup.sh once "before-$GIT_COMMIT"; fi
fi

# --- Start: the ingestor applies the migrations, then the feed list is loaded
docker compose up -d --remove-orphans --wait --wait-timeout 900
docker compose exec -T ingestor node dist/seed.js
docker image prune -f --filter label=studio.stbrn.mapr >/dev/null
docker compose ps
df -h / /data | sed 's/^/after: /'
curl -fsS http://127.0.0.1:8787/healthz && echo " DONE $GIT_COMMIT"
