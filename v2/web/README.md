# mapr web

The desk and its API: one Cloudflare Worker on `mapr.stbrn.studio`. The endpoints are in [API.md](API.md).

```mermaid
flowchart LR
  desk([Desk]) -- page, /api --> worker[Worker]
  desk <-- /live --> hub[LiveHub<br/>last 24 hours]
  worker <--> hub
  worker <--> d1[(D1<br/>accounts, watches,<br/>answers, briefs)]
  worker --> ai[Workers AI]
  worker -- tunnel --> server[Ingest server<br/>30 days of events]
```

## How it works

- **News in.** Every minute the Worker asks the ingest server for changes and hands them to LiveHub, a Durable Object. The hub stores the last 24 hours, gives each change a number and sends it to every open desk. A desk that connects with its last number gets what it missed.
- **Answers.** A question goes through the server's search. Gemma writes an answer from up to twelve of the events it finds, the closest and then the heaviest, and has to cite them. Citations of anything else are removed as the text streams.
- **Watches.** Places, categories and severity are matched on every sync. Watches with free words are checked every five minutes: search finds events near the words and Clef decides. An event alerts once per watch. Alerts go to open desks at once, and to browsers with notifications switched on at most every five minutes.
- **Brief.** Written once a morning from the heaviest events, at most two from one country.
- **Accounts.** Passkeys, with a recovery code for when they are all lost. Only hashes of session tokens and codes are stored.
- **When the server is away.** The desk, recent events, accounts and saved work stay up. Search, history and new answers return `upstream`.

## Files

| Path | Holds |
| --- | --- |
| `src/index.ts` | Routes and scheduled jobs |
| `src/live.ts`, `src/sync.ts` | The hub and the sync that feeds it |
| `src/ask.ts`, `src/brief.ts`, `src/watches.ts` | Everything that uses a model |
| `src/push.ts`, `src/client/public/sw.js` | Notifications for closed desks |
| `src/model.ts`, `src/quota.ts`, `src/cite.ts` | Model calls, their limits, and the citation check |
| `src/auth.ts`, `src/account.ts`, `src/pins.ts`, `src/copies.ts`, `src/markdown.ts` | Accounts and what they own |
| `src/events.ts`, `src/ingest.ts` | One event by id, and the client for the ingest server |
| `src/types.ts`, `src/window.ts` | Shared with the page |
| `src/client` | The page, below. Nothing loads from a third party. |
| `migrations` | D1 tables |

### The page

Preact and signals for the panels, and a WebGL2 map with no map library. `state.ts` holds what the desk knows as signals, and everything on screen follows from them.

| Path in `src/client` | Holds |
| --- | --- |
| `main.tsx`, `router.ts` | Start-up, keys, and the address: `/`, `/?q=`, `/e/:id` and the pages |
| `state.ts` | Events, the question, filters, the chosen event, replay, and the scene the map draws |
| `query.ts`, `geo/` | What a typed question means, and where an event is. Countries and cities from Natural Earth. |
| `answer.ts`, `account.ts`, `notify.ts`, `api.ts` | Calls to the Worker. Signed out, watches and saved events live in the browser. |
| `map/view.ts` | Camera flights, hands and keys, what to draw when |
| `map/proj.ts`, `map/shaders.ts` | The projection, once in TypeScript and once on the GPU. Change both together. |
| `map/labels.ts` | Which names, pins and callouts fit |
| `ui/`, `pages/`, `styles/` | Panels, pages, and the design in [DESIGN.md](../../DESIGN.md) |
| `public/` | Copied as it is: icons, manifest, headers, service worker |

`pnpm build` writes the page to `dist/public`, with scripts, styles and fonts under hashed names. `scripts/make-geo.mjs` rebuilds `geo/countries.json` and `geo/places.json` from Natural Earth and is only needed when the tables should change.

## Develop

```sh
pnpm install
pnpm typecheck
pnpm test                                   # builds the page, then runs vitest inside workerd
```

To run it all:

```sh
echo 'INGEST_TOKEN=...' > .dev.vars
pnpm exec wrangler d1 migrations apply mapr --local
pnpm dev --host localhost:8787 --var INGEST_URL:https://<ingest-host>
curl 'localhost:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*'   # one sync
```

Without `--host`, the Worker believes it is on the live address and passkeys fail. Model calls go to the real Workers AI and count against the daily allowance.

## Deploy

```sh
pnpm test
pnpm exec wrangler d1 migrations apply mapr --remote   # only when there is a new file in migrations
pnpm run deploy
```

Two secrets, set with `pnpm exec wrangler secret put <name>`:

| Secret | Holds |
| --- | --- |
| `INGEST_TOKEN` | The ingest server's API token |
| `VAPID_KEY` | The key that signs push notifications. Without it they are off. A new key ends every subscription: empty the `push_subs` table after setting one, and people turn notifications on again. |

To make a `VAPID_KEY` and set it without showing it:

```sh
node -e 'crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign"]).then(async k=>{const {kty,crv,d,x,y}=await crypto.subtle.exportKey("jwk",k.privateKey);process.stdout.write(JSON.stringify({kty,crv,d,x,y}))})' | pnpm exec wrangler secret put VAPID_KEY
```

## Cost

Everything fits what the Workers plan includes. Sockets hibernate, so an idle desk costs nothing.

Workers AI gives the account 10,000 free neurons a day. The ingest server uses up to 9,000 and the Worker up to 850. `src/quota.ts` splits that share between visitors, members, watches and the brief. When it runs out, model work waits until 00:00 UTC. It is never done by something worse.
