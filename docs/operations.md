# Operations

## Is it working?

```sh
curl -s https://mapr.stbrn.studio/healthz        # Worker: seconds since the last good sync, number of events
curl -s https://mapr-api.stbrn.studio/healthz    # server: database, last poll, feeds, queue
```

- `sync_age_s` should stay under 120. After 10 minutes without a good sync the Worker answers 503, and the server or the tunnel is the place to look.
- `last_poll.finishedAt` should be less than 35 minutes old.
- `sources.skipped` counts feeds that failed too often. They are tried again once a day.
- A large `queue.ready` is normal, because triage waits for the daily AI allowance. `queue.dead` should be 0.

## Deploy the server

Everything on the server lives under `/data/mapr`: `src` (this repository), `pg`, `secrets` and `models`. Keep the root drive clear, because it is small.

1. Copy the repository to `/data/mapr/src`.
2. On the server:

   ```sh
   cd /data/mapr/src/v2/deploy/stbrn-studios
   bash deploy.sh
   ```

The script can be run again safely. It creates missing secrets, builds the images, applies new migrations, loads the feed list and restarts what changed. The first run also downloads the models and builds the gazetteer, which takes a while.

Each deploy leaves old image layers behind. Clear them now and then with `docker builder prune`.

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
- Write it so that it can run twice (`IF NOT EXISTS`, `CREATE OR REPLACE`). On a new database, Postgres runs every file once and then the ingestor runs them again.

## When something breaks

| What you see | Where to look |
| --- | --- |
| The desk says Offline | The Worker's `/healthz`, then the Worker's logs in the Cloudflare dashboard |
| No new events | The server's `/healthz`. If the last poll is recent, look for `clustering stalled` in `docker compose logs ingestor` and check the embedder |
| New events have no category or severity | The AI allowance is spent, or the Workers AI token was rejected. The ingestor's log says which |
| Answers say they are paused | The Worker's share of the AI allowance is spent. It returns at 00:00 UTC |
| Search and answers fail, but the desk is live | The server's `/healthz` and the tunnel. The desk keeps its own copy of the last 24 hours |
| Events have no place | `docker compose logs embedder`. The gazetteer or the name model may still be loading |
| The disk is filling up | `docker system df`, then `docker builder prune` |
