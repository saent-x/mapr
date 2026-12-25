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
    hub[LiveHub<br/>last 24 hours]
    d1[(D1<br/>accounts, watches,<br/>answers, briefs)]
    worker <--> hub
    worker <--> d1
  end

  worker -- tunnel --> ingestor
  worker -- answers, watches, brief --> ai
  worker -- page and /api --> desk([Desk])
  hub -- live changes --> desk
```

## From report to map

1. **Poll.** The ingestor reads each feed at the feed's own pace: every 10 minutes when it always has something new, up to every hour when it rarely does. An unchanged feed costs one small request. A feed that keeps failing is tried less and less often, at least once a day.
2. **Store.** Each article gets a canonical URL, which is how repeats are dropped, and an outlet: the name it is shown and counted under. Two feeds of one paper are one outlet, and a Google News item belongs to the paper behind it.
3. **Cluster.** Each article is embedded and joins the event it is most like, or starts one. The next section says how.
4. **Triage.** Clef-flash on Workers AI decides whether the event matters, what kind it is and how severe. A small model trained on its earlier verdicts guesses which events are worth asking about first.
5. **Place and write.** For an event that matters, a small language model on our server writes an English headline and a summary, and says who was involved and where. The embedder finds that place, or the places the reports name, in a GeoNames gazetteer.
6. **Publish.** Each change moves the event's row in `event_activity`. Once a minute the Worker asks for everything after its last cursor, and hands the changes to LiveHub, a Durable Object. The hub keeps the last 24 hours, numbers each change and pushes it to every open desk. A desk that was away gives its last number and gets what it missed.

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
| Worker | Ingestor | `/v1/…`, with a bearer token | `v2/web/API.md`, part A |
| Desk | Worker | `/api/…`, and a WebSocket on `/live` | `v2/web/API.md`, part B |

The event's shape is written twice: the query in `v2/server/src/http/events.ts` and the type in `v2/web/src/types.ts`. Change both together.

## What is kept

| Data | Kept for |
| --- | --- |
| Article text | 72 hours |
| Article records, for spotting repeats | 7 days |
| Events, their vectors, sources and quoted spans of up to 300 characters | 30 days, or for as long as someone has the event saved. 14 days if triage said it does not matter, 4 if it was never judged |
| Answers and alerts | 30 days |
| Accounts, watches, saved events and reports | Until their owner deletes them |

On the server, `mapr_retention()` in the migrations enforces this every hour. On Cloudflare, the Worker does each morning.

## AI budget

Workers AI gives the account 10,000 free neurons a day. The two halves share them:

| Part | Limit | Set in |
| --- | --- | --- |
| Ingestor, for triage | 9,000 | `DAILY_NEURON_CEILING` |
| Worker, for answers, watches and the brief | 850 | `v2/web/src/quota.ts` |

The ingestor spreads its share over the day so that fresh events are always being scored. Events with more sources go first. Triage jobs for events more than 48 hours old are dropped. When a share runs out, that work waits for the reset at 00:00 UTC.

The limits count only what MAPR spends. Other projects on the same Cloudflare account are not counted yet.

## Choices and reasons

| Choice | Reason |
| --- | --- |
| Heavy work on our own server | Its cost does not rise with the number of articles |
| Postgres for rows, vectors and full text (ParadeDB) | One database to run, and search can combine meaning and keywords in one query |
| `BAAI/bge-m3` for embeddings | In our own test it grouped events nearly as well as the best model and ran 20 times faster on this CPU. The method is in `v2/embedder/README.md` |
| Similarity threshold of 0.62 to the average member | Tuned for `bge-m3` on labelled and live articles. It does not carry over to another model |
| Headlines and summaries by a small model on our own server | Every event that matters gets them, and the free AI allowance stays with triage |
| The last 24 hours live in the hub as well | The desk still opens if the server is down |
| Passkeys, with a recovery code | No passwords to leak and no email service to run |
| Answers must cite, and the Worker checks each citation | A reader can open the reports behind every sentence |
| Hibernating WebSockets in one Durable Object | An idle desk costs nothing |
| A bundled basemap | No map tiles, keys or requests to third parties |

Changing the embedding model means embedding every stored event again, because vectors from two models cannot be compared.

## Folders

The code sits under `v2/` because it was built beside an older version of MAPR. That version was removed in December 2026 and can be read at commit `4045e4e`.
