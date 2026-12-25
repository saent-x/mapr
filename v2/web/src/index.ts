import { Hono } from 'hono';
import { alerts, me, reports, saved, watches } from './account';
import { ANSWER_TTL, ask } from './ask';
import { auth, currentUser } from './auth';
import { latestBrief, writeBrief } from './brief';
import type { Env } from './env';
import { cached, categoryList, countryList, eventId, Failure, failure, int, limited, limit, optStr, sameOrigin, type AppEnv } from './http';
import { Ingest, IngestError } from './ingest';
import { hub, recentEvent, USER_HEADER } from './live';
import { ModelError } from './model';
import { syncPins } from './pins';
import { runSync } from './sync';
import type { EventResponse } from './types';
import { DAY, HOUR, log, MINUTE, utcDay } from './util';
import { ALERT_TTL, matchFilters, matchText } from './watches';

export { LiveHub } from './live';

/** No good sync for this long means the desk is showing old news. */
const STALE_MS = 10 * MINUTE;

const app = new Hono<AppEnv>();

app.use(async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  c.res.headers.set('x-content-type-options', 'nosniff');
  c.res.headers.set('cross-origin-resource-policy', 'same-origin');
  // Anything not marked otherwise may hold account data.
  if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
});
app.use(sameOrigin);

app.onError((err, c) => {
  if (err instanceof Failure) return failure(c, err);
  const upstream = err instanceof IngestError || err instanceof ModelError;
  log('request failed', { method: c.req.method, path: c.req.path, err }, upstream ? 'warn' : 'error');
  return failure(c, upstream ? new Failure('upstream', 'The archive is not answering. Try again soon.') : new Failure('internal', 'Something went wrong'));
});
app.notFound((c) => failure(c, new Failure('not_found', 'Not found')));

const ingest = (env: Env) => new Ingest(env.INGEST_URL, env.INGEST_TOKEN);

/* ---------- the desk ---------- */

app.get('/live', async (c) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('expected websocket', 426);
  // Browsers send Origin on every socket and do not apply CORS to it.
  const origin = c.req.header('origin');
  if (origin && origin !== new URL(c.req.url).origin) throw new Failure('forbidden', 'Cross-site request refused');
  await limit(c, 'RL_API');
  const user = await currentUser(c);
  const headers = new Headers(c.req.raw.headers);
  headers.delete(USER_HEADER);
  if (user) headers.set(USER_HEADER, user.id);
  return hub(c.env).fetch(new Request(c.req.raw, { headers }));
});

/** The 24-hour window. One data centre asks the hub at most every 15 seconds; the socket brings the rest. */
app.get('/api/events', async (c) => {
  const at = new Request(new URL('/api/events', c.req.url));
  let res = await caches.default.match(at);
  if (!res) {
    const { version, body } = await hub(c.env).window(Date.now());
    res = new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=15', etag: `W/"${version}"` } });
    c.executionCtx.waitUntil(caches.default.put(at, res.clone()));
  }
  const headers = new Headers(res.headers);
  // The browser keeps its copy but asks each time; unchanged costs a 304.
  headers.set('cache-control', 'public, no-cache');
  if (c.req.header('if-none-match') === headers.get('etag')) {
    await res.body?.cancel();
    return new Response(null, { status: 304, headers });
  }
  return new Response(res.body, { headers });
});

app.get('/api/events/:id', limited('RL_API'), async (c) => {
  const id = eventId(c.req.param('id'));
  return cached(c, `events/${id}`, 30, async (): Promise<EventResponse> => {
    try {
      return await ingest(c.env).event(id);
    } catch (err) {
      // The desk's own copy of recent events opens without the archive.
      const event = await recentEvent(c.env, id);
      if (event) return { event, related: [] };
      if (err instanceof IngestError && err.status === 404) throw new Failure('not_found', 'This event has expired or never existed');
      throw err;
    }
  });
});

app.get('/api/history', limited('RL_API'), async (c) => {
  const days = int(c.req.query('days'), 'days', 1, 30, 7);
  const min = int(c.req.query('min_severity'), 'min_severity', 0, 4, 0);
  return cached(c, `history?days=${days}&min_severity=${min}`, 300, () => ingest(c.env).history(Date.now() - days * DAY, min, 5000));
});

app.get('/api/search', limited('RL_API'), async (c) => {
  const q = optStr(c.req.query('q'), 'q', 300);
  const countries = countryList(c.req.query('country'));
  const categories = categoryList(c.req.query('category'));
  const minSeverity = int(c.req.query('min_severity'), 'min_severity', 0, 4, 0);
  const hours = int(c.req.query('hours'), 'hours', 1, 720, 720);
  const max = int(c.req.query('limit'), 'limit', 1, 100, 30);
  const key = new URLSearchParams({ q: q.toLowerCase(), country: countries.join(), category: categories.join(), min_severity: `${minSeverity}`, hours: `${hours}`, limit: `${max}` });
  return cached(c, `search?${key}`, 60, () => ingest(c.env).search({ q, countries, categories, minSeverity, since: Date.now() - hours * HOUR, limit: max }));
});

app.get('/api/sources', limited('RL_API'), (c) => cached(c, 'sources', 300, () => ingest(c.env).sources()));
app.get('/api/brief', limited('RL_API'), (c) => cached(c, 'brief', 300, async () => ({ brief: await latestBrief(c.env.DB) })));
app.post('/api/ask', ask);

/** For an uptime check: 503 when the desk has stopped getting news. */
app.get('/healthz', async (c) => {
  const h = await hub(c.env).health();
  const age = h.synced_at === null ? null : Date.now() - h.synced_at;
  const ok = age !== null && age < STALE_MS;
  return c.json({ ok, sync_age_s: age === null ? null : Math.round(age / 1000), events: h.events, seq: h.seq }, ok ? 200 : 503);
});

/* ---------- accounts ---------- */

app.route('/api/auth', auth);
app.use('/api/me/*', limited('RL_API'));
app.route('/api/me', me);
for (const [path, routes] of [
  ['watches', watches],
  ['alerts', alerts],
  ['saved', saved],
  ['reports', reports],
] as const) {
  app.use(`/api/${path}/*`, limited('RL_API'));
  app.route(`/api/${path}`, routes);
}

/* ---------- on a schedule ---------- */

export async function tick(env: Env, now: number): Promise<void> {
  if (!env.INGEST_TOKEN) throw new Error('INGEST_TOKEN is not set');
  const r = await runSync({ ingest: ingest(env), hub: hub(env), now });
  const alerts = await matchFilters(env, r.changed, now);
  if (r.received) log('sync', { ...r, changed: r.changed.length, alerts });
}

/** Rows past their use. Everything an account owns stays until its owner deletes it, apart from old alerts. */
export async function sweep(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM ceremonies WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM answers WHERE created_at < ?').bind(now - ANSWER_TTL),
    db.prepare('DELETE FROM alerts WHERE created_at < ?').bind(now - ALERT_TTL),
    db.prepare('DELETE FROM watch_checks WHERE at < ?').bind(now - ALERT_TTL),
    db.prepare('DELETE FROM pins WHERE want = 0 AND synced = 0'),
    db.prepare('DELETE FROM asks WHERE day < ?').bind(utcDay(now - 2 * DAY)),
    db.prepare('DELETE FROM ai_usage WHERE day < ?').bind(utcDay(now - 90 * DAY)),
  ]);
}

export default {
  fetch: app.fetch,
  async scheduled(controller, env) {
    const now = controller.scheduledTime;
    switch (controller.cron) {
      case '* * * * *':
        return tick(env, now);
      case '*/5 * * * *': {
        await syncPins(env);
        const alerts = await matchText(env, now);
        if (alerts) log('watches checked', { alerts });
        return;
      }
      default:
        // The morning runs: whichever comes first and works.
        await sweep(env.DB, now);
        await writeBrief(env, now);
    }
  },
} satisfies ExportedHandler<Env>;
