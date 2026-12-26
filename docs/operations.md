# Operations

## Is it working?

```sh
curl -s https://mapr.stbrn.studio/healthz        # Worker: seconds since the last good sync, number of events
curl -s https://mapr-api.stbrn.studio/healthz    # server: does it reach its database
```

- `sync_age_s` should stay under 120. After 10 minutes without a good sync the Worker answers 503, and the server or the tunnel is the place to look.
- The server answers `{"ok":true}` as long as it reaches its database.

The details need the API token, so ask on the server:

```sh
curl -s -H "Authorization: Bearer $(sudo cat /data/mapr/secrets/api_token)" http://127.0.0.1:8787/v1/status | jq
```

- `version` is the commit that runs.
- `last_article_at` should be a few minutes old, and `unclustered.oldest_min` under 10.
- `sources` counts the feeds that are `ok`, `slow` and `down`. `/v1/sources` lists them with their last error.
- `queue` shows what waits for each step. A long `triage` queue is normal, because it waits for the daily AI allowance. `failed` should be 0.

## Deploy the server

From a checkout on a machine with SSH access to the server:

```sh
v2/deploy/stbrn-studios/push.sh           # or push.sh <commit>
```

It copies the committed files to `/data/mapr/src` and runs `deploy.sh` there. That script can be run again safely. It creates missing secrets, builds the images, fetches the models and builds the gazetteer when they are missing or out of date, dumps the database if there is a migration to apply, and restarts what changed. The ingestor loads the feed list each time it starts. The server's `.env` stays as it is. The files as they were before go to `/data/mapr/src-before-<commit>`. Delete old ones when you no longer need them.

Everything on the server lives under `/data/mapr`: `src`, `pg`, `backups`, `secrets` and `models`. Keep the root drive clear, because it is small. Each deploy leaves build layers behind. Clear them now and then with `docker builder prune`.

## Change the feeds

Edit `v2/sources/sources.json` and deploy. The database follows the file: new feeds are added, changed ones updated, and feeds that left are removed, or switched off while reports still refer to them.

## Backups

A dump of everything but article text is made at 03:30 UTC each night in `/data/mapr/backups`, and the last seven are kept. A deploy with a migration first makes a full one, `before-<commit>.dump`, which stays until you delete it. To restore one:

```sh
cd /data/mapr/src/v2/deploy/stbrn-studios
docker compose stop ingestor
docker compose exec backup bash -c 'PGPASSWORD=$(cat /run/secrets/pg_password) pg_restore --clean --if-exists -d mapr /backups/<file>'
docker compose start ingestor
```

## Deploy the desk

```sh
cd v2/web
pnpm install
pnpm test
pnpm exec wrangler d1 migrations apply mapr --remote   # when v2/web/migrations has a new file
pnpm exec wrangler deploy
```

If a change touches both sides, deploy the server first. The desk ignores fields it does not know.

## Secrets

| Secret | Where |
| --- | --- |
| Database password, API token, Workers AI token, tunnel token | One file each in `/data/mapr/secrets`, readable only by the container's user |
| `INGEST_TOKEN`, the same value as the API token | `wrangler secret put INGEST_TOKEN` in `v2/web` |
| `VAPID_KEY`, which signs push notifications | `v2/web/README.md` says how to make it |

Never put a secret in this repository, in a chat or on a command line.

## Change a database

**Accounts (D1).** Add a numbered file to `v2/web/migrations` and apply it before deploying the Worker.

**Events (Postgres).** Add a numbered file to `v2/db/migrations`. The ingestor applies it when it starts.

- Never edit a file that has already run.
- Write it so that it can run twice (`IF NOT EXISTS`, `CREATE OR REPLACE`).

## When something breaks

| What you see | Where to look |
| --- | --- |
| The desk says Offline | The Worker's `/healthz`, then the Worker's logs in the Cloudflare dashboard |
| No new events | `/v1/status` on the server. If `last_article_at` is recent and `unclustered.oldest_min` grows, the embedder is the place to look, else `docker compose logs ingestor` |
| New events have no category or severity | The AI allowance is spent, or the Workers AI token was rejected. The ingestor's log says which |
| Headlines stay in the outlet's language | `docker compose logs writer`, and `queue.write` in `/v1/status`. One event takes 10 to 20 seconds |
| Answers say they are paused | The Worker's share of the AI allowance is spent. It returns at 00:00 UTC |
| Search and answers fail, but the desk is live | The server's `/healthz` and the tunnel. The desk keeps its own copy of the last 24 hours |
| Events have no place | `docker compose logs embedder`. The gazetteer or the name model may still be loading |
| The disk is filling up | `docker system df`, then `docker builder prune` |
