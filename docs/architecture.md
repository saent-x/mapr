# Architecture

Two halves. Our own server does the heavy, growing work: reading feeds, embeddings, writing and the database. Cloudflare serves the desk and pushes updates to it. A tunnel joins them, so the server has no open port.

```mermaid
flowchart LR
  feeds([News feeds]) --> ingestor

  subgraph server [Our server]
    ingestor[Ingestor<br/>v2/server]
    embedder[Embedder<br/>v2/embedder]
    writer[Writer<br/>Gemma 4, llama.cpp]
    db[(Postgres<br/>vectors and full text)]
    ingestor <--> db
    ingestor <--> embedder
    ingestor <--> writer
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

1. **Poll.** The ingestor reads each feed at the feed's own pace: every 10 minutes when it always has something new, up to every hour when it rarely does. An unchanged feed costs one small request. A feed that keeps failing is tried less and less often, at least once a day.
2. **Store.** Each article gets a canonical URL, which is how repeats are dropped, and an outlet: the name it is shown and counted under. Two feeds of one paper are one outlet, and a Google News item belongs to the paper behind it.
3. **Cluster.** Each article is embedded and joins the event it is most like, or starts one. The next section says how.
4. **Triage.** Clef-flash on Workers AI decides whether the event matters, what kind it is and how severe. A small model trained on its earlier verdicts guesses which events are worth asking about first.
5. **Place and write.** For an event that matters, a small language model on our server writes an English headline and a summary, and says who was involved and where. The embedder finds that place, or the places the reports name, in a GeoNames gazetteer.
6. **Publish.** Each change moves the event's row in `event_activity`. Once a minute the Worker asks for everything after its last cursor, updates the 24-hour window in KV, and tells LiveHub, which pushes the change to every open desk.

Steps 4 and 5 are jobs in a Postgres queue, one lane for each kind, so a crash or an outage delays them and loses nothing. They run again each time the number of outlets has doubled. The queue itself can be lost: at start, every recent event that misses a step gets its job.

## One event, one story

An article is compared with the *average member* of each active event, not with the event's centre. The centre of many loosely related articles is their common topic, and an event compared by its centre keeps growing until it is "the war" and not something that happened.

- **Joining** takes a mean similarity of 0.62. Older articles count for less, by a factor of *e* a day, so an event follows its story.
- **An outlet the event already has** needs 0.1 more. One outlet's articles resemble each other whatever they are about.
- **Ending:** an event takes no more articles after 48 quiet hours, or 96 hours after its first one.
- **Merging:** early reports of one story can differ enough to start two events. When an event has grown and the average similarity between its articles and another event's reaches 0.66, the two become one. The row that goes keeps a pointer (`merged_into`) to the one that stays.

The numbers were chosen on 1,000 labelled articles and checked on 7,744 live ones, for `bge-m3`. They do not carry over to another model.

## How the parts talk

| From | To | Interface | Defined in |
| --- | --- | --- | --- |
| Ingestor | Writer | `POST /v1/chat/completions` | `v2/server/src/write/writer.ts` |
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
