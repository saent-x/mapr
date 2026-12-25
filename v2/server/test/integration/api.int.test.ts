// The private API over HTTP, against a real ParadeDB. Vectors are bags of words (helpers/fakeEmbedder.ts).
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, createPool, touchEvent, toVector, withTx, type Db } from '../../src/db.js';
import { keywords } from '../../src/http/events.js';
import { createApiServer } from '../../src/http/server.js';
import { BudgetGate } from '../../src/jobs/budget.js';
import { log as rootLog, setLogLevel } from '../../src/log.js';
import { seedSources } from '../../src/seed.js';
import { fakeEmbedder, fakeVector } from '../helpers/fakeEmbedder.js';
import { dockerAvailable, MIGRATIONS_DIR, startDb, type TestDb } from '../helpers/pg.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const H = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * H).toISOString();

it('keeps the words worth matching', () => {
  expect(keywords('What is happening in Yemen, (Hodeidah)?')).toBe('Yemen Hodeidah');
  expect(keywords('what is the latest')).toBe('');
});

describe.skipIf(!dockerAvailable())('private API against ParadeDB', () => {
  let tdb: TestDb;
  let db: Db;
  let server: Server;
  let base: string;
  const ids: Record<string, number> = {};

  const get = async (path: string, init: RequestInit = {}): Promise<{ status: number; body: Json }> => {
    const r = await fetch(`${base}${path}`, { ...init, headers: { authorization: 'Bearer secret-token' } });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const titles = (r: { body: Json }) => r.body.events.map((e: Json) => e.title);

  async function event(key: string, title: string, o: { relevant?: boolean | null; severity?: number; country?: string; category?: string; hours?: number; sources?: string[]; original?: string } = {}) {
    const hours = o.hours ?? 2;
    const names = o.sources ?? ['Wire A'];
    const e = await db.query(
      `INSERT INTO events (title, title_original, summary, first_seen, last_seen, relevant, relevance_conf, severity, category, country, centroid, source_count, article_count, triaged_at)
       VALUES ($1, $2, $3, now() - make_interval(hours => $4 + 1), now() - make_interval(hours => $4), $5, 0.9, $6, $7, $8, $9, $10, $10, now()) RETURNING id`,
      [title, o.original ?? null, `Summary of ${key}.`, hours, o.relevant === undefined ? true : o.relevant, o.severity ?? 2, o.category ?? 'conflict', o.country ?? 'YE', toVector(fakeVector(title)), names.length],
    );
    const id = Number(e.rows[0].id);
    ids[key] = id;
    for (const [i, n] of names.entries()) {
      const [source, outlet] = n.split('/');
      await db.query(
        `INSERT INTO event_sources (event_id, source_id, outlet, url, title, published_at, span)
         SELECT $1, id, $2, $3, $4, now() - make_interval(mins => $5), 'Opening lines.' FROM sources WHERE name = $6`,
        [id, outlet ?? source, `https://x.example/${id}/${i}`, `${title} (${n})`, i, source],
      );
    }
    await db.query('INSERT INTO event_activity (event_id, updated_at) VALUES ($1, now() - make_interval(hours => $2))', [id, hours]);
    return id;
  }

  beforeAll(async () => {
    setLogLevel('error');
    tdb = await startDb();
    db = createPool(tdb.url, 6);
    await applyMigrations(db, MIGRATIONS_DIR);
    await seedSources(db, [
      { name: 'Wire A', url: 'https://a.example/rss', kind: 'rss', region: 'GLOBAL', category: 'world' },
      { name: 'Wire B', url: 'https://b.example/rss', kind: 'rss', region: 'YE' },
      { name: 'Wire C', url: 'https://c.example/rss', kind: 'rss', region: 'SA' },
      { name: 'News search', url: 'https://d.example/rss', kind: 'rss', region: 'KW' },
    ]);
    await event('port', 'Airstrike hits fuel port in Hodeidah', { severity: 3, sources: ['Wire A', 'Wire B', 'Wire C', 'News search/Daily One', 'News search/Daily Two'], original: 'غارة على ميناء الحديدة' });
    await event('port2', 'Fuel port in Hodeidah reopens after airstrike', { severity: 1, hours: 30 });
    await event('flood', 'Floods displace thousands in Jakarta', { severity: 2, country: 'ID', category: 'weather', sources: ['Wire A', 'Wire B'] });
    await event('old', 'Floods recede in Jakarta', { severity: 4, country: 'ID', category: 'weather', hours: 24 * 9 });
    await event('sport', 'Hodeidah football club wins port derby', { relevant: false });
    await event('unjudged', 'Hodeidah port untriaged item', { relevant: null });
    server = createApiServer({ db, embedder: fakeEmbedder, budget: new BudgetGate(db, 9000), apiToken: 'secret-token', version: 'abc123', log: rootLog });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server?.close(r) ?? r(null));
    await db?.end();
    await tdb?.stop();
  });

  it('keeps everything but a bare health check behind the token', async () => {
    const h = await fetch(`${base}/healthz`);
    expect([h.status, await h.json()]).toEqual([200, { ok: true }]);
    for (const p of ['/v1/events', `/v1/events/${ids.port}`, '/v1/search?q=x', '/v1/history', '/v1/sources', '/v1/status']) {
      expect((await fetch(`${base}${p}`)).status).toBe(401);
      expect((await fetch(`${base}${p}`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    }
    expect((await get('/v1/nope')).status).toBe(404);
    expect((await get('/v1/events/abc')).status).toBe(404);
    expect((await get('/v1/events', { method: 'POST' })).status).toBe(405);
    expect((await get('/v1/search?limit=0')).status).toBe(400);
  });

  it('pages through every change exactly once', async () => {
    const all = (await get(`/v1/events?since=${ago(24 * 20)}&limit=100`)).body;
    expect(all.count).toBe(6); // irrelevant ones too: the Worker drops them from its window
    expect(all.events[0]).not.toHaveProperty('centroid');
    const port = all.events.find((e: Json) => e.id === ids.port);
    expect(port.sources).toHaveLength(5);
    expect(port.sources.map((s: Json) => s.source)).toContain('Daily One');
    expect((await get('/v1/events?since=nope')).status).toBe(400);
    expect((await get('/v1/events?after=nope')).status).toBe(400);

    // Changes that share a timestamp, then changes microseconds apart.
    for (const at of [`now() - interval '1 hour'`, `now() - interval '1 minute' + make_interval(secs => event_id * 0.000137)`]) {
      const saved = (await db.query('SELECT * FROM event_activity')).rows;
      await db.query(`UPDATE event_activity SET updated_at = ${at}`);
      const seen: number[] = [];
      let url = '/v1/events?limit=1';
      let next = '';
      for (let i = 0; i < 20; i++) {
        const page = (await get(url)).body;
        seen.push(...page.events.map((e: Json) => e.id));
        next = page.next;
        if (!page.more) break;
        url = `/v1/events?limit=1&after=${encodeURIComponent(page.next)}`;
      }
      expect(seen.sort()).toEqual(all.events.map((e: Json) => e.id).sort());
      expect((await get(`/v1/events?after=${encodeURIComponent(next)}`)).body.count).toBe(0);
      for (const r of saved) await db.query('UPDATE event_activity SET updated_at = $2 WHERE event_id = $1', [r.event_id, r.updated_at]);
    }
  });

  it('waits for a change that is still being saved instead of passing it by', async () => {
    const [slow, quick] = [ids.port, ids.flood];
    const start = (await get(`/v1/events?since=${new Date().toISOString()}`)).body.next;
    const poll = async (after: string) => (await get(`/v1/events?after=${encodeURIComponent(after)}`)).body;
    let first: Json;
    await withTx(db, async (tx) => {
      await touchEvent(tx, slow!);
      await new Promise((r) => setTimeout(r, 20));
      await touchEvent(db, quick!); // starts later, saved first
      await new Promise((r) => setTimeout(r, 1100));
      first = await poll(start);
    });
    await new Promise((r) => setTimeout(r, 1100));
    const second = await poll(first.next);
    expect([first.events, second.events].map((l) => l.map((e: Json) => e.id))).toEqual([[], [slow, quick]]);
  });

  it('answers a request line that is no URL', async () => {
    const line = await new Promise<string>((ok, fail) => {
      const s = connect(Number(new URL(base).port), '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      s.once('data', (d) => ok(d.toString().split('\r\n')[0]!)).once('error', fail);
    });
    expect(line).toBe('HTTP/1.1 400 Bad Request');
  });

  it('gives one event with its reports and what is related', async () => {
    const { event: e, related } = (await get(`/v1/events/${ids.port}`)).body;
    expect(e).toMatchObject({ id: ids.port, title: 'Airstrike hits fuel port in Hodeidah', title_original: 'غارة على ميناء الحديدة', regions: ['KW', 'SA', 'YE'], source_count: 5 });
    expect(e.sources).toHaveLength(5);
    expect(e.sources[0]).toEqual({ source_id: expect.any(Number), source: 'Wire A', region: 'GLOBAL', url: expect.any(String), title: expect.any(String), published_at: expect.any(String), span: 'Opening lines.' });
    expect(related.map((r: Json) => r.id)).toEqual([ids.port2]); // not itself, not irrelevant ones, not the floods
    expect(related[0]).not.toHaveProperty('sources');
    expect((await get(`/v1/events/${ids.sport}`)).status).toBe(404);
    expect((await get('/v1/events/999999')).status).toBe(404);
  });

  it('searches by meaning and word, over relevant events only', async () => {
    const r = await get('/v1/search?q=airstrike%20on%20Hodeidah%20port&sources=2');
    expect(titles(r).slice(0, 2).sort()).toEqual(['Airstrike hits fuel port in Hodeidah', 'Fuel port in Hodeidah reopens after airstrike']);
    expect(titles(r).join()).not.toMatch(/football|untriaged/);
    const port = r.body.events.find((e: Json) => e.id === ids.port);
    expect(port.score).toBeGreaterThan(0.5);
    expect(port.sources.map((s: Json) => s.source)).toEqual(['Wire A', 'Wire B']);
    expect(r.body.events.find((e: Json) => e.id === ids.flood)?.score ?? 0).toBeLessThan(0.3);
    // The outlets' own words are searchable too.
    expect(titles(await get(`/v1/search?q=${encodeURIComponent('الحديدة')}&limit=1`))).toEqual(['Airstrike hits fuel port in Hodeidah']);
  });

  it('filters searches, and lists the newest without a query', async () => {
    expect(titles(await get('/v1/search?q=floods&country=id&category=weather&min_severity=3'))).toEqual(['Floods recede in Jakarta']);
    expect(titles(await get(`/v1/search?q=floods&country=ID&since=${ago(48)}`))).toEqual(['Floods displace thousands in Jakarta']);
    expect(titles(await get(`/v1/search?q=floods&country=ID&until=${ago(48)}`))).toEqual(['Floods recede in Jakarta']);
    expect(titles(await get(`/v1/search?changed_since=${ago(3)}&country=YE,ID`)).sort()).toEqual(['Airstrike hits fuel port in Hodeidah', 'Floods displace thousands in Jakarta']);
    expect(titles(await get('/v1/search?country=YE&limit=1'))).toEqual(['Airstrike hits fuel port in Hodeidah']);
    expect((await get('/v1/search?q=%22%28%27%20OR%201%3D1%20--')).status).toBe(200); // query syntax is just text
  });

  it('returns the weightiest events of a period, oldest first', async () => {
    const week = await get('/v1/history');
    expect(titles(week)).toEqual(['Fuel port in Hodeidah reopens after airstrike', 'Airstrike hits fuel port in Hodeidah', 'Floods displace thousands in Jakarta'].sort((a, b) => (a.startsWith('Fuel') ? -1 : b.startsWith('Fuel') ? 1 : 0)));
    expect(week.body.truncated).toBe(false);
    const top = await get(`/v1/history?since=${ago(24 * 30)}&limit=2`);
    expect(titles(top)).toEqual(['Floods recede in Jakarta', 'Airstrike hits fuel port in Hodeidah']);
    expect(top.body.truncated).toBe(true);
    expect(titles(await get(`/v1/history?since=${ago(24 * 30)}&min_severity=4`))).toEqual(['Floods recede in Jakarta']);
  });

  it('reports the state of every source', async () => {
    const set = (name: string, sql: string) => db.query(`UPDATE sources SET ${sql} WHERE name = $1`, [name]);
    await set('Wire A', `last_ok_at = now()`);
    await set('Wire B', `last_ok_at = now(), fail_count = 1`);
    await set('Wire C', `last_ok_at = now() - interval '2 days', fail_count = 6`);
    await set('News search', `enabled = false`);
    await db.query(`INSERT INTO articles (source_id, outlet, url, title, event_id) SELECT id, name, 'https://a.example/1', 't', $1 FROM sources WHERE name IN ('Wire A')`, [ids.port]);
    const s = (await get('/v1/sources')).body.sources;
    expect(s.map((x: Json) => [x.name, x.status, x.articles_24h, x.events_24h])).toEqual([
      ['News search', 'off', 0, 0], ['Wire A', 'ok', 1, 1], ['Wire B', 'slow', 0, 0], ['Wire C', 'down', 0, 0],
    ]);
    expect(s[1]).toMatchObject({ region: 'GLOBAL', category: 'world', url: 'https://a.example/rss', enabled: true });
  });

  it('pins and unpins', async () => {
    const pinned = async () => (await db.query('SELECT pinned FROM events WHERE id = $1', [ids.port])).rows[0].pinned;
    expect((await get(`/v1/pins/${ids.port}`, { method: 'PUT' })).status).toBe(204);
    expect(await pinned()).toBe(true);
    expect((await get(`/v1/pins/${ids.port}`, { method: 'DELETE' })).status).toBe(204);
    expect(await pinned()).toBe(false);
    expect((await get('/v1/pins/999999', { method: 'PUT' })).status).toBe(404);
    expect((await get('/v1/pins/999999', { method: 'DELETE' })).status).toBe(204); // letting go of an expired event is fine
    expect((await get(`/v1/pins/${ids.port}`)).status).toBe(404);
  });

  it('tells how the pipeline is doing', async () => {
    const s = (await get('/v1/status')).body;
    expect(s).toMatchObject({
      version: 'abc123',
      last_24h: { articles: 1, events: 4, relevant: 2 },
      unclustered: { articles: 0, oldest_min: 0 },
      ai: { neurons_used: 0, neurons_ceiling: 9000, spent: false },
      sources: { ok: 1, slow: 1, down: 1, off: 1 },
    });
    expect(s.last_article_at).toEqual(expect.any(String));
  });
});
