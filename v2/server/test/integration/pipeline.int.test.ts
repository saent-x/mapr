// Feeds -> articles -> events -> retention, against a real ParadeDB.
import { MockAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventIndex } from '../../src/cluster/index.js';
import { clusterPending, pendingBacklog } from '../../src/cluster/pipeline.js';
import { applyMigrations, createPool, type Db } from '../../src/db.js';
import { embedText, HttpEmbedder } from '../../src/embed/client.js';
import { changedEvents, eventDetail, setPinned } from '../../src/http/events.js';
import type { ParsedItem } from '../../src/feeds/parse.js';
import { pollDue, type PollDeps } from '../../src/ingest/poller.js';
import { storeItems } from '../../src/ingest/store.js';
import { log as rootLog, setLogLevel } from '../../src/log.js';
import { seedSources } from '../../src/seed.js';
import { Prior } from '../../src/triage/prior.js';
import { cosine, fakeVector, startFakeEmbedder } from '../helpers/fakeEmbedder.js';
import { dockerAvailable, MIGRATIONS_DIR, startDb, type TestDb } from '../helpers/pg.js';

const HAVE_DB = dockerAvailable();
if (!HAVE_DB) console.warn('integration tests skipped: no Docker daemon and no TEST_DATABASE_URL');

const H = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * H);
const item = (link: string, title: string, lead: string, publishedAt: Date | null = ago(1), outlet: string | null = null): ParsedItem => ({
  title, link, lead, bodyText: lead, publishedAt, outlet,
});
const OPTS = { preferHttps: true, lang: 'en', firstLook: false };
const PARAMS = { threshold: 0.8, windowHours: 48, maxAgeHours: 96 };

const QUAKE = {
  title: 'Magnitude 6.1 earthquake strikes northern Chile coast',
  lead: 'The quake struck at a depth of 35 km early on Tuesday, the US Geological Survey said, cutting power to thousands of homes near Antofagasta.',
};
const QUAKE_REWRITE = {
  title: 'Magnitude 6.1 earthquake strikes coast of northern Chile',
  lead: 'The quake struck early on Tuesday at a depth of 35 km, the US Geological Survey said, cutting power to thousands of homes near Antofagasta city.',
};
const BUDGET = {
  title: 'Parliament passes budget after marathon session',
  lead: 'Lawmakers approved the spending plan by a narrow margin late on Monday following weeks of coalition talks over defence funding.',
};

describe.skipIf(!HAVE_DB)('ingest and clustering against ParadeDB', () => {
  let tdb: TestDb;
  let db: Db;
  let emb: Awaited<ReturnType<typeof startFakeEmbedder>>;
  let index: EventIndex;
  let src: Record<string, { id: number; name: string }>;
  const log = rootLog.child({ test: 'int' });

  beforeAll(async () => {
    setLogLevel('error');
    tdb = await startDb();
    db = createPool(tdb.url, 6);
    expect(await applyMigrations(db, MIGRATIONS_DIR)).toContain('0006_one_event_one_story.sql');
    expect(await applyMigrations(db, MIGRATIONS_DIR)).toEqual([]); // recorded, not re-applied
    emb = await startFakeEmbedder();
    index = await EventIndex.load(db, PARAMS);
    await seedSources(db, [
      { name: 'Wire A', url: 'https://a.example/rss', kind: 'rss', region: 'GLOBAL' },
      { name: 'Wire B', url: 'https://b.example/rss', kind: 'rss', region: 'GLOBAL' },
      { name: 'Wire C', url: 'https://c.example/rss', kind: 'rss', region: 'LATAM' },
      { name: 'News search', url: 'https://d.example/rss', kind: 'rss', region: 'KW' },
      { name: 'GDELT', url: 'theme:TERROR', kind: 'gdelt', region: 'GLOBAL' },
    ]);
    const r = await db.query<{ id: number; name: string }>('SELECT id, name FROM sources');
    src = Object.fromEntries(r.rows.map((x) => [x.name, x]));
  });

  afterAll(async () => {
    await emb?.close();
    await db?.end();
    await tdb?.stop();
  });

  const run = (ix = index) =>
    clusterPending({ db, embedder: new HttpEmbedder({ url: emb.url, batchSize: 32, backoffMs: 1 }), index: ix, prior: new Prior(), embedBatch: 32, log });

  it('test texts behave as intended under the fake embedder', () => {
    const v = (x: { title: string; lead: string }) => fakeVector(embedText(x.title, x.lead));
    expect(cosine(v(QUAKE), v(QUAKE_REWRITE))).toBeGreaterThanOrEqual(0.8);
    expect(cosine(v(QUAKE), v(BUDGET))).toBeLessThan(0.5);
  });

  it('stores each article once, and only while it is news', async () => {
    const quake = item('https://a.example/quake?utm_source=rss#x', QUAKE.title, QUAKE.lead);
    const old = item('https://a.example/last-week', 'Last week', '', ago(49));
    expect(await storeItems(db, src['Wire A']!, [quake, old], OPTS)).toBe(1);
    expect(await storeItems(db, src['Wire B']!, [item('http://A.example/quake/?fbclid=1', QUAKE.title, QUAKE.lead)], OPTS)).toBe(0);
    expect((await db.query('SELECT url FROM articles')).rows).toEqual([{ url: 'https://a.example/quake' }]);
  });

  it('takes an undated item as new only the first time, also after its article expired', async () => {
    const undated = item('https://c.example/undated', 'Undated story about harbour dredging', '', null);
    const archive = item('https://c.example/archive', 'Undated story from the archive', '', null);
    expect(await storeItems(db, src['Wire C']!, [archive], { ...OPTS, firstLook: true })).toBe(0);
    expect(await storeItems(db, src['Wire C']!, [archive, undated], OPTS)).toBe(1);
    await db.query(`DELETE FROM articles WHERE url = 'https://c.example/undated'`);
    expect(await storeItems(db, src['Wire C']!, [archive, undated], OPTS)).toBe(0);
  });

  it('clusters: a similar report joins, an unrelated one starts an event', async () => {
    await storeItems(db, src['Wire B']!, [item('https://b.example/world/chile-quake', QUAKE.title, `${QUAKE.lead} No casualties.`)], OPTS);
    await storeItems(db, src['Wire C']!, [item('https://c.example/chile', QUAKE_REWRITE.title, QUAKE_REWRITE.lead)], OPTS);
    await storeItems(db, src['Wire A']!, [item('https://a.example/budget', BUDGET.title, BUDGET.lead)], OPTS);
    expect(await run()).toEqual({ created: 2, joined: 2, merged: 0, skipped: 0, failed: 0 });

    const ev = await db.query(`SELECT id, title, article_count, source_count, cohesion, vec_weight FROM events ORDER BY id`);
    expect(ev.rows).toHaveLength(2);
    const [quake, budget] = ev.rows;
    expect(quake).toMatchObject({ title: QUAKE.title, article_count: 3, source_count: 3 });
    expect(quake.cohesion).toBeGreaterThan(0.85);
    expect(quake.cohesion).toBeLessThan(1);
    expect(quake.vec_weight).toBeCloseTo(3, 2);
    expect(budget).toMatchObject({ title: BUDGET.title, article_count: 1, source_count: 1 });
    const es = await db.query(`SELECT url, span FROM event_sources WHERE event_id = $1 ORDER BY url`, [quake.id]);
    expect(es.rows.map((r) => r.url)).toEqual(['https://a.example/quake', 'https://b.example/world/chile-quake', 'https://c.example/chile']);
    expect(es.rows.every((r) => r.span.length <= 300)).toBe(true);

    // One triage job per event however many reports arrive, the widely reported one first.
    const jobs = await db.query(`SELECT kind, dedupe_key FROM jobs ORDER BY priority DESC`);
    expect(jobs.rows).toEqual([{ kind: 'triage', dedupe_key: `triage:${quake.id}` }, { kind: 'triage', dedupe_key: `triage:${budget.id}` }]);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const snap = async () => (await db.query(`SELECT id, article_count, source_count, centroid::text AS c FROM events ORDER BY id`)).rows;
    const before = await snap();
    expect(await run()).toEqual({ created: 0, joined: 0, merged: 0, skipped: 0, failed: 0 });
    expect(await snap()).toEqual(before);
  });

  it('goes on after a restart where it left off', async () => {
    const reloaded = await EventIndex.load(db, PARAMS);
    expect(reloaded.size).toBe(index.size);
    const v = fakeVector(embedText(QUAKE_REWRITE.title, QUAKE_REWRITE.lead));
    const now = Date.now();
    expect(reloaded.nearest(v, now, 'someone new')!.eventId).toBe(index.nearest(v, now, 'someone new')!.eventId);
    expect(reloaded.nearest(v, now, 'someone new')!.similarity).toBeCloseTo(index.nearest(v, now, 'someone new')!.similarity, 2);
  });

  it('counts the outlets behind an aggregator, not the aggregator', async () => {
    const t = 'Ferry sinks off Zanzibar with dozens aboard';
    const l = 'A passenger ferry sank off Zanzibar on Thursday with dozens of people aboard, the coast guard said.';
    await storeItems(db, src['News search']!, [item('https://news.example/1', t, l, ago(1), 'Daily One'), item('https://news.example/2', t, l, ago(1), 'Daily Two'), item('https://news.example/3', t, l, ago(1), 'Daily One')], OPTS);
    expect(await run()).toMatchObject({ created: 1, joined: 2 });
    expect((await db.query(`SELECT article_count, source_count FROM events WHERE title = $1`, [t])).rows).toEqual([{ article_count: 3, source_count: 2 }]);
  });

  it('makes one event of two once their coverage shows they are the same story', async () => {
    // Two directions 0.72 apart, and reports in between that lean to the first.
    const vec = (y: number) => {
      const v = new Array<number>(1024).fill(0);
      v[0] = 1 / Math.hypot(1, y);
      v[1] = y / Math.hypot(1, y);
      return v;
    };
    const y: Record<string, number> = { 'Blast heard in harbour': 0.4, 'Warehouse on fire': -0.4 };
    const pass = async (title: string, outlet: string) => {
      await storeItems(db, src['News search']!, [item(`https://news.example/m/${outlet}`, title, '', ago(1), outlet)], OPTS);
      const embedder = { embed: async (texts: string[]) => texts.map((t) => vec(y[t.replace(/\W+$/, '')] ?? 0.1)) };
      return clusterPending({ db, embedder, index, prior: new Prior(), embedBatch: 32, log });
    };
    const row = async (title: string) => (await db.query('SELECT * FROM events WHERE title = $1', [title])).rows[0];
    await pass('Blast heard in harbour', 'One');
    await pass('Warehouse on fire', 'Two');
    const [blast, fire] = [await row('Blast heard in harbour'), await row('Warehouse on fire')];
    // The desk already shows the second; the first was saved, and is where an earlier merge went.
    await db.query('UPDATE events SET relevant = true, relevance_conf = 0.9, triaged_at = now(), triaged_sources = 1 WHERE id = $1', [fire.id]);
    await db.query('UPDATE events SET pinned = true WHERE id = $1', [blast.id]);
    await db.query(`INSERT INTO events (title, first_seen, last_seen, merged_into) VALUES ('Earlier merge', now(), now(), $1)`, [blast.id]);

    const middle = [];
    for (const outlet of ['Three', 'Four', 'Five']) middle.push(await pass('Explosion at port warehouse', outlet));
    expect(middle.map((s) => [s.joined, s.merged])).toEqual([[1, 0], [1, 0], [0, 1]]);
    expect(await row('Warehouse on fire')).toMatchObject({ relevant: true, pinned: true, article_count: 5, source_count: 5, merged_into: null });
    expect(await row('Blast heard in harbour')).toMatchObject({ relevant: false, pinned: false, merged_into: fire.id, centroid: null });
    expect((await row('Earlier merge')).merged_into).toBe(fire.id);
    expect((await db.query('SELECT count(*)::int AS n FROM articles WHERE event_id = $1', [fire.id])).rows[0].n).toBe(5);
    expect((await db.query(`SELECT dedupe_key FROM jobs WHERE (payload->>'event_id')::bigint = ANY ($1)`, [[blast.id, fire.id]])).rows.map((r) => r.dedupe_key).sort()).toEqual([`triage:${fire.id}`, `write:${fire.id}`]);
    expect((await eventDetail(db, Number(blast.id)))!.event).toMatchObject({ id: Number(fire.id) });
    expect(await setPinned(db, Number(blast.id), false)).toBe(true);
    expect(await row('Warehouse on fire')).toMatchObject({ pinned: false });
    await new Promise((r) => setTimeout(r, 1100)); // the feed holds the last second back
    const changes = await changedEvents(db, { at: new Date(Date.now() - H).toISOString(), id: 0 }, 1000);
    expect(changes.events.find((e) => e.id === Number(blast.id))).toMatchObject({ relevant: false, merged_into: Number(fire.id) });
    expect(changes.events.find((e) => e.id === Number(fire.id))).toMatchObject({ relevant: true, merged_into: null, title_original: null });
    expect((await EventIndex.load(db, PARAMS)).size).toBe(index.size);
    await db.query('DELETE FROM events WHERE id = $1', [fire.id]); // the merged ones go with it
    index.drop(Number(fire.id));
    expect((await db.query(`SELECT count(*)::int AS n FROM events WHERE merged_into IS NOT NULL`)).rows[0].n).toBe(0);
  });

  it('asks for a second look once the outlets have doubled, unless the verdict was a clear no', async () => {
    await db.query('DELETE FROM jobs');
    const verdict = (title: string, relevant: boolean, conf: number) =>
      db.query(`UPDATE events SET relevant = $2, relevance_conf = $3, triaged_at = now(), triaged_sources = 1, written_sources = 1 WHERE title = $1 RETURNING id`, [title, relevant, conf]);
    await verdict(QUAKE.title, false, 0.95);
    const budget = (await verdict(BUDGET.title, true, 0.9)).rows[0].id;
    const more = async (n: number) => {
      for (const [k, x] of [['q', QUAKE], ['b', BUDGET]] as const) {
        await storeItems(db, src['News search']!, [item(`https://news.example/${k}${n}`, x.title, x.lead, ago(1), `Outlet ${n}`)], OPTS);
      }
      await run();
      return (await db.query(`SELECT dedupe_key FROM jobs ORDER BY kind`)).rows.map((r) => r.dedupe_key);
    };
    expect(await more(1)).toEqual([]);
    expect(await more(2)).toEqual([`triage:${budget}`, `write:${budget}`]);
  });

  it('reports how long the oldest unclustered article has waited, so a stalled embedder shows', async () => {
    expect(await pendingBacklog(db)).toEqual({ count: 0, oldestMin: 0 });
    await storeItems(db, src['Wire B']!, [item('https://b.example/rail', 'Rail repairs suspend night services', '')], OPTS);
    await db.query(`UPDATE articles SET fetched_at = now() - interval '2 hours' WHERE url = 'https://b.example/rail'`);
    expect(await pendingBacklog(db)).toEqual({ count: 1, oldestMin: 120 });
    await db.query(`DELETE FROM articles WHERE url = 'https://b.example/rail'`);
  });

  it('polls at the pace of the feed: new items, 304, refused headers, failures', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const deps: PollDeps = {
      db,
      log,
      cfg: { concurrency: 4, timeoutMs: 2000, maxBodyBytes: 1_000_000, maxRedirects: 3, userAgent: 't' },
      fetchOverrides: { dispatcher: agent, resolver: async () => ['93.184.216.34'] },
    };
    await db.query(`UPDATE sources SET enabled = (name = 'Wire B')`);
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>B</title>
      <item><title>Port strike halts container traffic</title><link>http://b.example/port-strike?utm_source=x</link>
      <pubDate>${new Date().toUTCString()}</pubDate><description>Dock workers walked out.</description></item></channel></rss>`;
    const o = agent.get('https://b.example');
    const due = () => db.query(`UPDATE source_polls SET next_poll_at = now()`);
    const state = async () =>
      (await db.query(`SELECT fail_count, last_error, etag, plain_headers, interval_min, round(extract(epoch FROM next_poll_at - now()) / 60)::int AS next_min
                       FROM sources JOIN source_polls ON source_id = id WHERE name = 'Wire B'`)).rows[0];

    // Refuses our headers, accepts plain ones.
    o.intercept({ path: '/rss', headers: { 'user-agent': 't' } }).reply(403, '');
    o.intercept({ path: '/rss', headers: { accept: '*/*' } }).reply(200, rss, { headers: { etag: '"v1"', 'content-type': 'application/rss+xml' } });
    expect(await pollDue(deps)).toEqual({ polled: 1, failed: 0, newArticles: 1 });
    expect(await state()).toMatchObject({ fail_count: 0, etag: '"v1"', plain_headers: true, interval_min: 30, next_min: 30 });
    expect((await db.query(`SELECT url FROM articles WHERE url LIKE '%port-strike%'`)).rows).toEqual([{ url: 'https://b.example/port-strike' }]);
    expect(await pollDue(deps)).toMatchObject({ polled: 0 }); // not due yet

    await due();
    o.intercept({ path: '/rss', headers: { 'if-none-match': '"v1"', accept: '*/*' } }).reply(304, '');
    expect(await pollDue(deps)).toEqual({ polled: 1, failed: 0, newArticles: 0 });
    expect(await state()).toMatchObject({ etag: '"v1"', interval_min: 37.5 });

    for (const next of [30, 60, 120, 240]) {
      await due();
      o.intercept({ path: '/rss' }).reply(500, 'down');
      expect(await pollDue(deps)).toMatchObject({ failed: 1 });
      expect((await state()).next_min).toBe(next);
    }
    expect(await state()).toMatchObject({ fail_count: 4, last_error: 'FetchError: HTTP 500', etag: '"v1"', interval_min: 37.5 });

    await due();
    o.intercept({ path: '/rss' }).reply(200, rss, { headers: { etag: '"v2"' } });
    expect(await pollDue(deps)).toMatchObject({ failed: 0, newArticles: 0 }); // same body, nothing new
    expect(await state()).toMatchObject({ fail_count: 0, last_error: null });
    await agent.close();
  });

  it('keeps visible events 30 days, irrelevant ones 14, unjudged ones 4, pinned ones for good', async () => {
    await run();
    await db.query('DELETE FROM events');
    expect((await db.query('SELECT count(*)::int AS n FROM articles WHERE event_id IS NOT NULL')).rows[0].n).toBe(0); // they go with their event
    const cases: Array<[string, boolean | null, number, boolean]> = [
      ['visible 29d', true, 29, false], ['visible 31d', true, 31, false], ['pinned 31d', true, 31, true],
      ['irrelevant 13d', false, 13, false], ['irrelevant 15d', false, 15, false], ['unjudged 3d', null, 3, false], ['unjudged 5d', null, 5, false],
    ];
    for (const [title, relevant, days, pinned] of cases) {
      await db.query(`INSERT INTO events (title, relevant, first_seen, last_seen, pinned) VALUES ($1, $2, now() - make_interval(days => $3), now() - make_interval(days => $3), $4)`, [title, relevant, days, pinned]);
    }
    await db.query(`INSERT INTO articles (source_id, outlet, url, title, fetched_at) VALUES ($1, 'Wire A', 'https://a.example/8d', 'x', now() - interval '8 days')`, [src['Wire A']!.id]);
    await db.query('SELECT mapr_retention()');
    expect((await db.query('SELECT title FROM events ORDER BY id')).rows.map((r) => r.title)).toEqual(['visible 29d', 'pinned 31d', 'irrelevant 13d', 'unjudged 3d']);
    expect((await db.query(`SELECT count(*)::int AS n FROM articles WHERE url = 'https://a.example/8d'`)).rows[0].n).toBe(0);
  });

  // Last: it switches the other tests' feeds off.
  it('makes the sources match the file, and keeps a feed that left it for as long as reports need it', async () => {
    await db.query(`UPDATE sources SET fail_count = 2 WHERE name = 'Wire A'`);
    await db.query(`INSERT INTO sources (name, url, kind) VALUES ('Never used', 'https://n.example/rss', 'rss')`);
    await storeItems(db, src['Wire B']!, [item('https://b.example/late', 'Late report', '')], OPTS);
    const r = await seedSources(db, [
      { name: 'Wire A (renamed)', url: 'https://a.example/rss', kind: 'rss', region: 'GLOBAL' },
      { name: 'Wire E', url: 'https://e.example/rss', kind: 'rss', region: 'GLOBAL' },
    ]);
    expect(r).toMatchObject({ inserted: 1, updated: 1 });
    const rows = (await db.query('SELECT name, enabled, fail_count FROM sources')).rows;
    expect(rows).toContainEqual({ name: 'Wire A (renamed)', enabled: true, fail_count: 2 });
    expect(rows).toContainEqual({ name: 'Wire E', enabled: true, fail_count: 0 });
    expect(rows).toContainEqual({ name: 'Wire B', enabled: false, fail_count: 0 });
    expect(rows.map((x) => x.name)).not.toContain('Never used');
  });
});
