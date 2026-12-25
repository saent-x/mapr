# mapr

A live OSINT watch desk by stbrn studio. It reads about 380 news feeds, groups the reports into events, places each event, and shows them on a globe or flat map that you can question.

Live at [mapr.stbrn.studio](https://mapr.stbrn.studio).

## What is where

| Path | What it is | Runs on |
| --- | --- | --- |
| [`v2/web`](v2/web) | Cloudflare Worker and the desk page | Cloudflare |
| [`v2/server`](v2/server) | Reads feeds, builds events, runs the job queue, serves the API (TypeScript) | Our server |
| [`v2/embedder`](v2/embedder) | Embeddings and place names (Python, CPU) | Our server |
| [`v2/db/migrations`](v2/db/migrations) | Postgres schema | Our server |
| [`v2/sources`](v2/sources) | The feed list | Loaded at deploy |
| [`v2/deploy`](v2/deploy) | Compose file, tunnel route and deploy script | Our server |

- [docs/architecture.md](docs/architecture.md): how the parts fit together, and why
- [docs/operations.md](docs/operations.md): deploy, check and fix the live system
- [PRODUCT.md](PRODUCT.md): who it is for and what it must hold to
- [DESIGN.md](DESIGN.md): how the desk looks and reads

## Set up

You need Node 22, pnpm (`corepack enable`), Python 3.12, and Docker for the database tests.

Run the desk with a page of its own on `localhost:8787`:

```sh
cd v2/web
pnpm install
pnpm dev
```

It starts with an empty map. To fill it, point it at an ingestor API as described in [`v2/web/README.md`](v2/web/README.md).

## Check a change

```sh
scripts/check.sh            # everything
scripts/check.sh web        # one part: server, web, embedder or deploy
```

CI runs the same script on every pull request, one job per part.
