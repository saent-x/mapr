# Architecture

Two halves. Our own server does the heavy, growing work: reading feeds, embeddings and the database. Cloudflare serves the desk and pushes updates to it. A tunnel joins them, so the server has no open port.

```mermaid
flowchart LR
  feeds([News feeds]) --> ingestor

  subgraph server [Our server]
    ingestor[Ingestor<br/>v2/server]
    embedder[Embedder<br/>v2/embedder]
    db[(Postgres<br/>vectors and full text)]
    ingestor <--> db
    ingestor <--> embedder
  end

  ingestor -- triage --> ai[Workers AI]

  subgraph cloudflare [Cloudflare, v2/web]
    worker[Worker]
    kv[(KV<br/>last 24 hours)]
    hub[LiveHub<br/>Durable Object]
    worker <--> kv
    worker --> hub
  end

  worker -- tunnel --> ingestor
  worker -- page and /api/events --> desk([Desk])
  hub -- live changes --> desk
```

## From report to map

1. **Poll.** Every 30 minutes the ingestor reads each feed. An unchanged feed costs one small request. A feed that keeps failing is skipped and tried again once a day.
2. **Store.** Each article gets a canonical URL, which is how exact repeats are dropped, and a MinHash signature for near repeats.
3. **Cluster.** A near repeat joins the event of the article it copies. Anything else is embedded and compared with recent events. It joins the closest one if that is similar enough and close enough in time, or starts a new event.
4. **Place.** The embedder finds place names in the headlines and looks them up in a GeoNames gazetteer.
5. **Triage.** Clef-flash on Workers AI decides whether the event matters, what kind it is and how severe. An event is triaged again when more outlets pick it up.
6. **Publish.** Each change moves the event's row in `event_activity`. Once a minute the Worker asks for everything after its last cursor, updates the 24-hour window in KV, and tells LiveHub, which pushes the change to every open desk.

Steps 4 and 5 are jobs in a Postgres queue, so a crash or an outage delays them and loses nothing.

## How the parts talk

| From | To | Interface | Defined in |
| --- | --- | --- | --- |
| Ingestor | Embedder | `POST /embed`, `POST /geocode` | `v2/embedder/mapr_embedder/server.py` |
| Worker | Ingestor | `GET /v1/events`, with a bearer token and a cursor | `v2/server/src/http/server.ts` |
| Desk | Worker | `GET /api/events`, then a WebSocket on `/live` | `v2/web/src/index.ts`, `v2/web/src/live.ts` |

The event's shape is written twice: the query in `v2/server/src/http/server.ts` and the type in `v2/web/src/types.ts`. Change both together.

## What is kept

| Data | Kept for |
| --- | --- |
| Article text | 72 hours |
| Article records, for spotting repeats | 7 days |
| Events, their vectors, sources and quoted spans of up to 300 characters | 30 days, or for good once pinned |

`mapr_retention()` in the migrations enforces this every hour.

## AI budget

Workers AI gives the account a free daily allowance. The ingestor stops at `DAILY_NEURON_CEILING`, which sits below it, and spreads that over the day so fresh events are always being scored. Events with more sources go first. When the allowance runs out, jobs wait for the reset at 00:00 UTC. Triage jobs for events more than 48 hours old are dropped.

The gate counts only what MAPR spends. Other projects on the same Cloudflare account are not counted yet.

## Choices and reasons

| Choice | Reason |
| --- | --- |
| Heavy work on our own server | Its cost does not rise with the number of articles |
| Postgres for rows, vectors and full text (ParadeDB) | One database to run, and search can combine meaning and keywords in one query |
| `BAAI/bge-m3` for embeddings | In our own test it grouped events nearly as well as the best model and ran 20 times faster on this CPU. The method is in `v2/embedder/README.md` |
| Similarity threshold of 0.71 | Tuned for `bge-m3` in the same test. It does not carry over to another model |
| A one-value KV snapshot | The desk still opens if the server is down |
| Hibernating WebSockets in one Durable Object | An idle desk costs nothing |
| A bundled basemap | No map tiles, keys or requests to third parties |

Changing the embedding model means embedding every stored event again, because vectors from two models cannot be compared.

## Folders

The code sits under `v2/` because it was built beside an older version of MAPR. That version was removed in December 2026 and can be read at commit `4045e4e`.
