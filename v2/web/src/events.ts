// One event by its id, from wherever it still is.
import { Hono } from 'hono';
import type { Env } from './env';
import { cached, eventId, Failure, limit, limited, type AppEnv, type Ctx } from './http';
import { Ingest, IngestError } from './ingest';
import { hub, recentEvent } from './live';
import type { EventResponse, MaprEvent } from './types';

export const archive = (env: Env) => new Ingest(env.INGEST_URL, env.INGEST_TOKEN);

const orGone = (err: unknown): never => {
  if (err instanceof IngestError && err.status === 404) throw new Failure('not_found', 'This event has expired or never existed');
  throw err;
};

/** From the desk's window, or else from the archive. */
export const findEvent = async (env: Env, id: number): Promise<MaprEvent> => (await recentEvent(env, id)) ?? (await archive(env).event(id).catch(orGone)).event;

/** GET /api/events/:id, with every source and related events. */
export const eventDetail = new Hono<AppEnv>().get('/:id', limited('RL_API'), async (c) => {
  const id = eventId(c.req.param('id'));
  // An open desk asks again when a live message says the event changed, and must not get the copy from before.
  const version = await hub(c.env).version(id);
  const res = await cached(c, `events/${id}?v=${version}`, 60, async (): Promise<EventResponse> => {
    try {
      return await archive(c.env).event(id);
    } catch (err) {
      // The desk's own copy of a recent event opens without the archive.
      const event = await recentEvent(c.env, id);
      return event ? { event, related: [] } : orGone(err);
    }
  });
  res.headers.set('cache-control', 'no-cache');
  return res;
});

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** GET /e/:id: the page itself, carrying the event's headline so that a chat shows what was shared. */
export async function eventPage(c: Ctx): Promise<Response> {
  const [page, event] = await Promise.all([
    c.env.ASSETS.fetch(new URL('/', c.req.url)),
    limit(c, 'RL_API')
      .then(() => findEvent(c.env, eventId(c.req.param('id'))))
      // The page opens all the same and says what it finds.
      .catch(() => null),
  ]);
  const headers = new Headers(page.headers);
  headers.delete('etag');
  headers.set('cache-control', 'no-cache, no-transform');
  const res = new Response(page.body, { status: page.status, headers });
  if (!event) return res;

  const where = [event.place, event.country].filter(Boolean).join(', ');
  const meta = {
    'og:type': 'article',
    'og:site_name': 'mapr',
    'og:title': event.title,
    'og:description': event.summary ?? [where, `${event.source_count} ${event.source_count === 1 ? 'source' : 'sources'}`].filter(Boolean).join(' · '),
    'og:url': new URL(`/e/${event.id}`, c.req.url).href,
    'twitter:card': 'summary',
  };
  return new HTMLRewriter()
    .on('title', { element: (e) => void e.setInnerContent(`${event.title} · mapr`) })
    .on('head', { element: (e) => void e.append(Object.entries(meta).map(([k, v]) => `<meta property="${k}" content="${attr(v)}">`).join('\n'), { html: true }) })
    .transform(res);
}
