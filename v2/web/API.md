# API

Two layers. The desk talks to the Worker on `mapr.stbrn.studio` (part B). The Worker talks to the ingest server through the tunnel (part A). `src/types.ts` holds every shape by name.

`country` is an ISO alpha-2 code. Times are ISO 8601 in UTC.

## Events

| Shape | Used in | Holds |
| --- | --- | --- |
| `DeskEvent` | Lists, live messages, search | What the map draws. `regions` lists the countries its outlets report from. |
| `MaprEvent` | One event in full | `DeskEvent` plus `facts`, `sources`, `pinned` and `triaged_at` |
| `Cited` | Answers, briefs, reports | A short copy with up to three sources and its point on the map. It is stored with the text, so it outlives the event. |

`title` is the English headline, a few minutes after an event appears. Until then it is the outlet's own. `title_original` is the outlet's own when the two differ. An event is sent again when its headline, summary or place arrives.

## A. Ingest server, private

Every request carries `Authorization: Bearer <INGEST_TOKEN>`.

| Endpoint | Returns |
| --- | --- |
| `GET /v1/events?since=` or `?after=`, `&limit=` | `{ count, next, more, events: MaprEvent[] }`, oldest change first. `next` is the cursor for `after`. Events of any relevance. `merged_into` names the event that one became part of. The Worker works out `regions` itself. |
| `GET /v1/events/:id` | `{ event: MaprEvent, related: DeskEvent[] }`. The newest 100 sources and up to 6 related events. 404 once the event has expired. |
| `GET /v1/search?q=&country=&category=&min_severity=&since=&until=&changed_since=&limit=&sources=` | `{ events }`, best first, over 30 days. `score` is the cosine similarity, 0 to 1. `sources=N` adds the newest N sources from different outlets. |
| `GET /v1/history?since=&until=&min_severity=&limit=` | `{ events: DeskEvent[], truncated }`. The heaviest `limit` events, oldest first. |
| `GET /v1/sources` | `{ sources: SourceInfo[] }` |
| `GET /v1/status` | How the server is doing: last article and event, feeds by state, queue, AI use. For people, the Worker does not call it. |
| `PUT /v1/pins/:id`, `DELETE /v1/pins/:id` | 204. A pinned event is kept past 30 days. |

All but `/v1/events` return only events with `relevant = true`.

Two events that turn out to be one story are merged. The one that goes is sent once more on `/v1/events`, with `relevant = false` and `merged_into`. After that its id stands for the event it became, in `/v1/events/:id` and `/v1/pins/:id` alike.

## B. Worker, public

Bodies are JSON. An error is `{ error, code }`: `error` is a sentence for the reader, `code` never changes.

| Code | Status | Meaning |
| --- | --- | --- |
| `invalid` | 400 | The input is wrong |
| `signed_out` | 401 | Needs an account |
| `forbidden` | 403 | A write from another site |
| `not_found` | 404 | Gone, or somebody else's |
| `rate_limited` | 429 | Too many requests this minute |
| `quota` | 429 | The day's questions are used up, or the account is full |
| `ai_paused` | 503 | The day's AI allowance is used up. It returns at 00:00 UTC. |
| `upstream` | 502 | The ingest server or the model did not answer |
| `internal` | 500 | A bug |

Writes are accepted from the site's own pages only.

### Events

| Endpoint | Returns |
| --- | --- |
| `GET /api/events` | `{ seq, written_at, events: DeskEvent[] }`, the last 24 hours. Has an ETag. |
| `GET /api/events/:id` | `{ event: MaprEvent, related: DeskEvent[] }`, at any age still kept. The `event.id` differs from `:id` when that event was merged into another. |
| `GET /api/history?days=7&min_severity=` | `{ events: DeskEvent[], truncated }`, up to 30 days and 5,000 events |
| `GET /api/search?q=&country=YE,SA&category=&min_severity=&hours=&limit=` | `{ events: ScoredEvent[] }`, best first, over 30 days |
| `GET /api/sources` | `{ sources: SourceInfo[] }` |
| `GET /api/brief` | `{ brief: Brief \| null }`, one a day |
| `GET /e/:id` | The desk, with the event's headline in the page's title and link preview |
| `GET /healthz` | `{ ok, sync_age_s, events, seq }`. 503 when no sync has worked for 10 minutes. |

### Live updates

Open `/live?seq=N` with the `seq` of the list you hold. The hub sends what changed since, then everything new.

| Message | Meaning |
| --- | --- |
| `{ type: 'events', seq, upsert, remove }` | Put `upsert` in, take the ids in `remove` out, and keep `seq` for the next connection |
| `{ type: 'reload' }` | Too far behind. Fetch `/api/events` again. |
| `{ type: 'alert', alert }` | A watch matched. Signed-in desks only. |

`ping` gets `pong`. Events leave the desk after 24 hours without a message. Close code 4001 means this session ended: connect again, signed out.

`/sw.js` shows push notifications. Clicking one opens the desk, or sends an open one the message `{ type: 'open', url }`.

### Ask

`POST /api/ask` with `{ q, countries?, min_severity?, hours?, after? }`. `after` is the id of the answer this question may follow; it does no harm when the subject is new. The reply is an event stream:

| Event | Data |
| --- | --- |
| `sources` | `{ events: Cited[] }`, before any text |
| `delta` | `{ text }`. Citations are `[id]`, never split between two deltas, and only ever name an event in `sources`. |
| `done` | `{ id, event_ids, usage }` |
| `error` | `{ error, code }` |

3 questions a day signed out, 20 signed in. A question that finds no reports or gets no answer is not counted. The same question within 20 minutes gets the same answer and costs nothing.

### Account

Sign-in uses passkeys: no password, no email, no third party. The page uses the browser's own `PublicKeyCredential.parseCreationOptionsFromJSON`, `parseRequestOptionsFromJSON` and `credential.toJSON()`.

| Step | Calls |
| --- | --- |
| Create an account | `POST /api/auth/register/options { name }`, then `navigator.credentials.create`, then `POST /api/auth/register/verify { credential }`. Returns `{ user, recovery_code }`. The code is shown once. |
| Add a passkey | The same two calls while signed in |
| Sign in | `POST /api/auth/login/options {}`, then `navigator.credentials.get`, then `POST /api/auth/login/verify { credential }`. Returns `{ user }`. |
| Every passkey lost | `POST /api/auth/recover { code }`. Returns `{ user, recovery_code }` and signs out every other device. |
| Sign out | `POST /api/auth/logout`, or `?all=1` for every device |

| Endpoint | Does |
| --- | --- |
| `GET /api/me` | `MeResponse`: who is signed in, passkeys, unread alerts, today's questions |
| `PATCH /api/me { name }` | Renames the account |
| `DELETE /api/me` | Deletes the account and everything in it |
| `GET /api/me/export` | Downloads everything the account holds |
| `POST /api/me/recovery-code` | `{ recovery_code }`. The old code stops working. |
| `PATCH /api/me/passkeys/:id { name }`, `DELETE /api/me/passkeys/:id` | Renames or removes a passkey. The last one stays. |

### What an account keeps

| Endpoint | Notes |
| --- | --- |
| `GET /api/watches`, `POST /api/watches`, `PATCH /api/watches/:id`, `DELETE /api/watches/:id` | `WatchInput` in, `Watch` out, 20 at most. `query` is what was typed, `text` the words that are not a place, a category or a severity. |
| `GET /api/alerts?unread=1` | `{ alerts: Alert[], unread }`, the newest 200, kept 30 days |
| `POST /api/alerts/read { ids }` or `{ all: true }` | `{ unread }` |
| `GET /api/me/push` | `{ key }`, to pass to `pushManager.subscribe` as `applicationServerKey`. Null when notifications are not set up. |
| `PUT /api/me/push`, `DELETE /api/me/push { endpoint }` | Turns notifications on with `PushSubscription.toJSON()`, or off. Signing out turns them off too. |
| `GET /api/saved`, `PUT /api/saved/:event_id { note? }`, `DELETE /api/saved/:event_id` | Saved events outlive the 30 days, 500 at most. Leaving out `note` keeps the one there. When a saved event is merged into another, the save and its note move there. |
| `GET /api/reports`, `POST /api/reports { answer_id, title? }`, `GET /api/reports/:id`, `DELETE /api/reports/:id` | An answer kept with its sources, 200 at most |
