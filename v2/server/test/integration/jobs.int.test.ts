// The job queue and what runs on it (triage, geocoding, writing), against a real ParadeDB.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, createPool, toVector, type Db } from '../../src/db.js';
import type { GeoInput, GeoResult, Geocoder } from '../../src/geo/client.js';
import { BudgetGate, neuronsUsed, recordNeurons } from '../../src/jobs/budget.js';
import { geocodeHandler, loadGeoInput } from '../../src/jobs/geocode.js';
import { dropAgedJobs, enqueue, enqueueGeocode, enqueueTriage, enqueueWrite, MAX_ATTEMPTS } from '../../src/jobs/queue.js';
import { refillQueue } from '../../src/jobs/refill.js';
import { JobRunner, type JobHandler, type RunnerOptions } from '../../src/jobs/runner.js';
import { loadReports, writeHandler } from '../../src/jobs/write.js';
import { log as rootLog, setLogLevel } from '../../src/log.js';
import { seedSources } from '../../src/seed.js';
import { triageHandler, type TriageEvent, type TriageResult } from '../../src/triage/jobs.js';
import { Prior } from '../../src/triage/prior.js';
import type { Report, Written } from '../../src/write/writer.js';
import { fakeVector } from '../helpers/fakeEmbedder.js';
import { dockerAvailable, MIGRATIONS_DIR, startDb, type TestDb } from '../helpers/pg.js';

const YES: TriageResult = { relevant: true, relevanceConf: 0.9, category: 'conflict', severity: 3, severityConf: 0.7 };
const NO: TriageResult = { relevant: false, relevanceConf: 0.9, category: null, severity: null, severityConf: null };

class FakeGeocoder implements Geocoder {
  calls: GeoInput[] = [];
  result: GeoResult = { place: 'Kharkiv', country: 'UA', lat: 49.98, lon: 36.25, precision: 'city', confidence: 0.9 };
  fail = false;
  async geocode(event: GeoInput): Promise<GeoResult> {
    if (this.fail) throw new Error('geocoder HTTP 503: geocoder not loaded');
    this.calls.push(event);
    return this.result;
  }
}

describe.skipIf(!dockerAvailable())('jobs against ParadeDB', () => {
  let tdb: TestDb;
  let db: Db;
  const log = rootLog.child({ test: 'jobs' });

  beforeAll(async () => {
    setLogLevel('error');
    tdb = await startDb();
    db = createPool(tdb.url, 4);
    await applyMigrations(db, MIGRATIONS_DIR);
    await seedSources(db, [
      { name: 'Kyiv Independent', url: 'https://ua.example/rss', kind: 'rss', region: 'UA' },
      { name: 'Wire', url: 'https://w.example/rss', kind: 'rss', region: 'GLOBAL' },
      { name: 'EU desk', url: 'https://eu.example/rss', kind: 'rss', region: 'EU' },
      { name: '#news', url: 'https://social.example/rss', kind: 'rss', region: 'GLOBAL', category: 'social' },
    ]);
  });
  afterAll(async () => {
    await db?.end();
    await tdb?.stop();
  });
  beforeEach(async () => {
    await db.query('DELETE FROM jobs');
  });

  async function event(title: string, sources: Array<[string, string, string | null]> = [], o: { hoursAgo?: number; relevant?: boolean } = {}): Promise<number> {
    const e = await db.query<{ id: string }>(
      `INSERT INTO events (title, first_seen, last_seen, source_count, article_count, relevant, centroid, triaged_at)
       VALUES ($1, now() - make_interval(hours => $2), now() - make_interval(hours => $2), $3, $3, $4, $5, CASE WHEN $4::bool IS NULL THEN NULL ELSE now() END) RETURNING id`,
      [title, o.hoursAgo ?? 1, Math.max(1, sources.length), o.relevant ?? null, toVector(fakeVector(title))],
    );
    const id = Number(e.rows[0]!.id);
    for (const [name, t, span] of sources) {
      await db.query(
        `INSERT INTO event_sources (event_id, source_id, outlet, url, title, published_at, span) SELECT $1, id, name, $2, $3, now(), $4 FROM sources WHERE name = $5`,
        [id, `https://x.example/${id}/${name}`, t, span, name],
      );
    }
    return id;
  }
  const row = async (id: number) => (await db.query('SELECT * FROM events WHERE id = $1', [id])).rows[0];
  const keys = async () => (await db.query('SELECT dedupe_key FROM jobs ORDER BY priority DESC, id')).rows.map((r) => r.dedupe_key);
  const runner = (handler: JobHandler, o: Partial<RunnerOptions> = {}) => new JobRunner(db, { handler, log, baseBackoffMs: 1000, ...o });
  const probe = (run: JobHandler['run']): JobHandler => ({ kind: 'probe', run });

  it('runs the most important job first, then the newest, each queued once', async () => {
    const order: unknown[] = [];
    const r = runner(probe(async (j) => void order.push((j.payload as { n: number }).n)));
    for (const n of [1, 2, 3]) await enqueue(db, 'probe', { n }, `probe:${n}`);
    await enqueue(db, 'probe', { n: 1 }, 'probe:1', 5); // again: only its priority changes
    await enqueue(db, 'other', { n: 9 }, 'other:9', 99); // another lane's job
    while ((await r.runOnce()) === 'done');
    expect(order).toEqual([1, 3, 2]);
    expect(await keys()).toEqual(['other:9']);
  });

  it('retries with backoff, stops after 8 attempts, and starts over when queued again', async () => {
    let calls = 0;
    const r = runner(probe(async () => { calls++; throw new Error('boom'); }));
    await enqueue(db, 'probe', {}, 'p');
    expect(await r.runOnce()).toBe('retry');
    expect((await db.query('SELECT attempts, last_error FROM jobs')).rows).toEqual([{ attempts: 1, last_error: 'boom' }]);
    expect(await r.runOnce()).toBe('idle'); // backing off
    for (let i = 2; i <= MAX_ATTEMPTS; i++) {
      await db.query('UPDATE jobs SET run_after = now()');
      expect(await r.runOnce()).toBe(i === MAX_ATTEMPTS ? 'dead' : 'retry');
    }
    expect(await r.runOnce()).toBe('idle');
    expect(calls).toBe(MAX_ATTEMPTS);
    await enqueue(db, 'probe', {}, 'p');
    expect((await db.query('SELECT attempts FROM jobs')).rows[0].attempts).toBe(0);
  });

  it('runs a job once more when it is queued again while it runs', async () => {
    let runs = 0;
    const r = runner(probe(async () => { if (++runs === 1) await enqueue(db, 'probe', {}, 'p'); }));
    await enqueue(db, 'probe', {}, 'p');
    expect(await r.runOnce()).toBe('done');
    expect((await db.query('SELECT attempts, locked_at FROM jobs')).rows).toEqual([{ attempts: 0, locked_at: null }]);
    expect(await r.runOnce()).toBe('done');
    expect(await r.runOnce()).toBe('idle');
    expect(runs).toBe(2);
  });

  it('never runs a job twice at once, and gives it back uncounted on shutdown', async () => {
    let slow = 0;
    const r = runner(probe(async () => { slow++; await new Promise((ok) => setTimeout(ok, 200)); }));
    await enqueue(db, 'probe', {}, 'p');
    expect((await Promise.all([r.runOnce(), r.runOnce(), r.runOnce()])).filter((o) => o === 'done')).toHaveLength(1);
    expect(slow).toBe(1);

    const ac = new AbortController();
    await enqueue(db, 'probe', {}, 'q');
    await runner(probe(async () => { ac.abort(); throw new Error('aborted'); })).runOnce(ac.signal);
    expect((await db.query('SELECT attempts, locked_at FROM jobs')).rows).toEqual([{ attempts: 0, locked_at: null }]);
  });

  it('holds AI jobs while the budget is closed, and warns once', async () => {
    const warned: string[] = [];
    const spy = { ...log, child: () => log, warn: (m: string) => void warned.push(m) };
    let ran = 0;
    const h = probe(async () => void ran++);
    await enqueue(db, 'probe', {}, 'p');
    await recordNeurons(db, 6000);
    await recordNeurons(db, 3000);
    expect(await neuronsUsed(db, new Date())).toBe(9000);
    const full = runner(h, { budget: new BudgetGate(db, 9000), log: spy });
    expect(await full.runOnce()).toBe('deferred');
    expect(await full.runOnce()).toBe('deferred');
    expect(warned).toHaveLength(1);
    // Paced: today's share is used up, the rest of the day's is not.
    expect(await runner(h, { budget: new BudgetGate(db, 9001, -86_400_000) }).runOnce()).toBe('deferred');
    expect(ran).toBe(0);
    expect(await runner(h, { budget: new BudgetGate(db, 9001) }).runOnce()).toBe('done');
    await db.query('DELETE FROM ai_usage');
  });

  it('triages, then queues place and summary for what is relevant', async () => {
    const seen: TriageEvent[] = [];
    let answer = YES;
    const h = triageHandler(db, { triage: async (e) => (seen.push(e), answer) }, 48);
    const id = await event('Strike on Kharkiv', [['Kyiv Independent', 'Strike on Kharkiv', 'Missiles hit.'], ['Wire', 'Missiles hit Kharkiv', null]]);
    await enqueueTriage(db, id, 0.7, 2);
    expect(await runner(h).runOnce()).toBe('done');
    expect(seen[0]).toMatchObject({ id, title: 'Strike on Kharkiv', sourceCount: 2, pRelevant: null });
    expect(seen[0]!.sources).toHaveLength(2);
    expect(await row(id)).toMatchObject({ relevant: true, category: 'conflict', severity: 3, triaged_sources: 2 });
    expect((await keys()).sort()).toEqual([`geo:${id}`, `write:${id}`]);
    expect((await db.query('SELECT 1 FROM event_activity WHERE event_id = $1', [id])).rowCount).toBe(1);

    await db.query('DELETE FROM jobs');
    answer = NO;
    const dull = await event('Cup final tonight', [['Wire', 'Cup final tonight', null]]);
    const old = await event('Strike last week', [], { hoursAgo: 60 });
    await enqueueTriage(db, dull, null, 1);
    await enqueueTriage(db, old, null, 1);
    while ((await runner(h).runOnce()) === 'done');
    expect(await row(dull)).toMatchObject({ relevant: false, category: null, severity: null });
    expect(await keys()).toEqual([]);
    expect(seen).toHaveLength(2); // nothing is spent on old events
    // Not judged twice on the same outlets. Once they have doubled it is, and knows the first said yes.
    await enqueueTriage(db, id, 1, 2);
    await runner(h).runOnce();
    expect(seen).toHaveLength(2);
    await db.query('UPDATE events SET source_count = 4 WHERE id = $1', [id]);
    await enqueueTriage(db, id, 1, 4);
    await runner(h).runOnce();
    expect(seen[2]!.pRelevant).toBe(1);
  });

  it('builds the geocoder input: weighted texts, ISO outlet countries, the writer\'s word', async () => {
    const id = await event('Strike on Kharkiv', [
      ['Kyiv Independent', 'Strike on Kharkiv', 'Russian missiles hit Kharkiv overnight.'],
      ['Wire', 'Missile attack hits Ukrainian city', null],
      ['EU desk', 'Kharkiv struck again', 'Officials in Kharkiv said...'],
    ]);
    const input = (await loadGeoInput(db, id))!;
    expect(input.texts[0]).toEqual({ text: 'Strike on Kharkiv', weight: 3 });
    expect(input.texts.slice(1).map((t) => t.weight).sort()).toEqual([0.5, 0.5, 1, 1]);
    expect(input.sourceCountries).toEqual(['UA']);
    expect(input.hint).toBeNull();
    await db.query(`UPDATE events SET facts = '{"where": {"place": "Kharkiv", "country": "Ukraine"}}' WHERE id = $1`, [id]);
    expect((await loadGeoInput(db, id))!.hint).toEqual({ place: 'Kharkiv', country: 'Ukraine' });
    expect(await loadGeoInput(db, -1)).toBeNull();
  });

  it('places an event, tells the Worker only when the place changed, retries while the geocoder loads', async () => {
    const id = await event('Fire in Kharkiv', [['Wire', 'Fire in Kharkiv', null]]);
    const g = new FakeGeocoder();
    const activity = async () => (await db.query('SELECT updated_at FROM event_activity WHERE event_id = $1', [id])).rows[0]?.updated_at?.getTime();
    g.fail = true;
    await enqueueGeocode(db, id);
    expect(await runner(geocodeHandler(db, g)).runOnce()).toBe('retry');
    g.fail = false;
    await db.query('UPDATE jobs SET run_after = now()');
    expect(await runner(geocodeHandler(db, g)).runOnce()).toBe('done');
    expect(await row(id)).toMatchObject({ place: 'Kharkiv', country: 'UA', geo_precision: 'city' });
    const first = await activity();
    expect(first).toBeDefined();
    await enqueueGeocode(db, id);
    expect(await runner(geocodeHandler(db, g)).runOnce()).toBe('done');
    expect(await activity()).toBe(first);
  });

  it('writes headline, summary and facts, keeps the original headline, and places the event again', async () => {
    const id = await event('Ataque a Járkov', [['Wire', 'Ataque a Járkov', 'Misiles.'], ['Kyiv Independent', 'Strike on Kharkiv', null]], { relevant: true });
    await db.query(`INSERT INTO articles (source_id, outlet, url, title, body_text, event_id) SELECT source_id, outlet, url, title, 'Full text of the report.', event_id FROM event_sources WHERE event_id = $1 AND title = 'Strike on Kharkiv'`, [id]);
    const seen: Report[][] = [];
    let out: Written = { headline: 'Missiles hit Kharkiv', summary: 'Missiles hit the city.', place: 'Kharkiv', country: 'Ukraine', people: ['A B'], orgs: [] };
    const h = writeHandler(db, { write: async (r) => (seen.push(r), out) });
    await enqueueWrite(db, id, 2, 3);
    expect(await runner(h).runOnce()).toBe('done');
    expect(seen[0]!.map((r) => r.text).sort()).toEqual(['Full text of the report.', 'Misiles.']);
    expect(await row(id)).toMatchObject({
      title: 'Missiles hit Kharkiv', title_original: 'Ataque a Járkov', summary: 'Missiles hit the city.', written_sources: 2,
      facts: { people: ['A B'], orgs: [], where: { place: 'Kharkiv', country: 'Ukraine' } },
    });
    expect(await keys()).toEqual([`geo:${id}`]);
    // Written again without a usable headline: the last good one and the original both stay.
    out = { ...out, headline: null };
    await db.query('UPDATE events SET source_count = 4 WHERE id = $1', [id]);
    await enqueueWrite(db, id, 4);
    await runner(h).runOnce();
    expect(await row(id)).toMatchObject({ title: 'Missiles hit Kharkiv', title_original: 'Ataque a Járkov' });
  });

  it('gives the writer posts on social media last', async () => {
    const id = await event('Mines', [['#news', 'BREAKING mines', 'A post.'], ['Wire', 'Mines hit tanker', null], ['EU desk', 'Tanker hits mine', 'A report.']], { relevant: true });
    expect((await loadReports(db, id))!.reports.map((r) => r.outlet)).toEqual(['EU desk', 'Wire', '#news']);
  });

  it('refills an empty queue with whatever recent events still miss, once', async () => {
    await db.query('DELETE FROM events');
    const unjudged = await event('Unjudged flood');
    const likely = await event('Unjudged missile strike');
    await event('Unjudged but old', [], { hoursAgo: 60 });
    const relevant = await event('Relevant', [], { relevant: true });
    await event('Irrelevant', [], { relevant: false });
    await enqueue(db, 'triage', { event_id: unjudged }, `triage:${unjudged}`);
    await db.query('UPDATE jobs SET attempts = $1', [MAX_ATTEMPTS]); // given up on: gets another chance
    const prior = new Prior();
    prior.set([...fakeVector('Unjudged missile strike').map((x) => x * 4), 0]);
    expect(await refillQueue(db, prior, 48)).toBe(4);
    expect((await keys()).slice(0, 2)).toEqual([`triage:${likely}`, `triage:${unjudged}`]);
    expect((await keys()).slice(2).sort()).toEqual([`geo:${relevant}`, `write:${relevant}`]);
    expect((await row(likely)).p_relevant).toBeGreaterThan(0.9);
    expect(await refillQueue(db, prior, 48)).toBe(0);

    await db.query(`UPDATE events SET last_seen = now() - interval '3 days' WHERE id = $1`, [likely]);
    await enqueue(db, 'triage', { event_id: -1 }, 'triage:gone');
    expect(await dropAgedJobs(db, 'triage', 48)).toBe(2);
  });

  it('trains the relevance model on stored verdicts and keeps it across restarts', async () => {
    await db.query('DELETE FROM events');
    const words = { yes: ['missile', 'flood', 'coup', 'strike', 'quake'], no: ['recipe', 'fashion', 'football', 'concert', 'holiday'] };
    const rows = Array.from({ length: 2400 }, (_, i) => {
      const yes = i % 3 === 0;
      const w = yes ? words.yes : words.no;
      return [`${w[i % 5]} ${w[(i >> 2) % 5]} story number ${i}`, yes] as const;
    });
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400);
      await db.query(
        `INSERT INTO events (title, relevant, triaged_at, centroid) SELECT t, r, now(), c::halfvec FROM unnest($1::text[], $2::bool[], $3::text[]) AS x(t, r, c)`,
        [part.map((r) => r[0]), part.map((r) => r[1]), part.map((r) => toVector(fakeVector(r[0])))],
      );
    }
    const m = await new Prior().train(db, log);
    expect(m).toMatchObject({ rows: 2400 });
    expect(m!.auc).toBeGreaterThan(0.95);
    const p = new Prior();
    expect(await p.load(db)).toBeInstanceOf(Date);
    expect(p.score(fakeVector('missile strike story'))).toBeGreaterThan(0.5);
    expect(p.score(fakeVector('football concert story'))).toBeLessThan(0.3);
  });
});
