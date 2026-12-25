// Migrations that rewrite events, on a database that already holds some.
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, createPool, toVector, type Db } from '../../src/db.js';
import { fakeVector } from '../helpers/fakeEmbedder.js';
import { dockerAvailable, MIGRATIONS_DIR, startDb, type TestDb } from '../helpers/pg.js';

describe.skipIf(!dockerAvailable())('migrations on a database in use', () => {
  let tdb: TestDb;
  let db: Db;
  const dir = mkdtempSync(path.join(tmpdir(), 'mapr-migrations-'));
  /** Apply every migration up to and including `last`. */
  const migrate = (last: string) => {
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f <= last)) cpSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    return applyMigrations(db, dir);
  };

  beforeAll(async () => {
    tdb = await startDb();
    db = createPool(tdb.url, 2);
    await migrate('0006');
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true });
    await db?.end();
    await tdb?.stop();
  });

  it('0006 keeps what people can see, knows what was judged, and names the outlets', async () => {
    const ins = await db.query(`INSERT INTO sources (name, url, kind) VALUES ('Yemen — Saba (Arabic)', 'https://s.example/rss', 'rss') RETURNING id`);
    const add = async (title: string, relevant: boolean | null, days: number) => {
      const e = await db.query(
        `INSERT INTO events (title, relevant, triaged_at, source_count, centroid, first_seen, last_seen)
         VALUES ($1, $2, CASE WHEN $2::bool IS NOT NULL THEN now() END, 3, $3, now() - make_interval(days => $4), now() - make_interval(days => $4)) RETURNING id`,
        [title, relevant, toVector(fakeVector(title)), days],
      );
      await db.query(`INSERT INTO event_sources (event_id, source_id, url, title) VALUES ($1, $2, $3, $4)`, [e.rows[0].id, ins.rows[0].id, `https://s.example/${title}`, title]);
      await db.query(`INSERT INTO articles (source_id, url, title, event_id) VALUES ($1, $2, $3, $4)`, [ins.rows[0].id, `https://s.example/${title}`, title, e.rows[0].id]);
    };
    await add('seen', true, 20);
    await add('unjudged', null, 1);
    await add('unjudged and old', null, 6);
    await add('dismissed', false, 6);
    await add('dismissed and old', false, 20);

    expect(await migrate('0007')).toEqual(['0006_one_event_one_story.sql']);
    const events = await db.query('SELECT title, triaged_sources, pg_typeof(centroid)::text AS type FROM events ORDER BY id');
    expect(events.rows).toEqual([
      { title: 'seen', triaged_sources: 3, type: 'halfvec' },
      { title: 'unjudged', triaged_sources: null, type: 'halfvec' },
      { title: 'dismissed', triaged_sources: 3, type: 'halfvec' },
    ]);
    expect((await db.query('SELECT DISTINCT outlet FROM event_sources')).rows).toEqual([{ outlet: 'Saba' }]);
    expect((await db.query('SELECT count(*)::int AS n FROM articles WHERE event_id IS NULL')).rows[0].n).toBe(0); // nothing to cluster again
  });

  it('0007 cuts an event that ran for weeks back to its first 96 hours', async () => {
    const src = (await db.query('SELECT id FROM sources LIMIT 1')).rows[0].id;
    const add = async (title: string, hoursAgo: number[], pinned = false) => {
      const e = await db.query(
        `INSERT INTO events (title, title_original, summary, relevant, pinned, triaged_at, written_at, geocoded_at, centroid, first_seen, last_seen)
         VALUES ('Written', $1, 'About everything', true, $2, now(), now(), now(), $3, now() - make_interval(hours => $4), now() - make_interval(hours => $5)) RETURNING id`,
        [title, pinned, toVector(fakeVector(title)), Math.max(...hoursAgo), Math.min(...hoursAgo)],
      );
      for (const h of hoursAgo) {
        const url = `https://s.example/${title}/${h}`;
        await db.query(
          `INSERT INTO event_sources (event_id, source_id, outlet, url, title, published_at) VALUES ($1, $2, $3, $4, $3, now() - make_interval(hours => $5))`,
          [e.rows[0].id, src, `${title} ${h}`, url, h],
        );
        await db.query(
          `INSERT INTO articles (source_id, outlet, url, title, event_id, fetched_at) VALUES ($1, 'x', $2, 'x', $3, now() - make_interval(hours => $4))`,
          [src, url, e.rows[0].id, h],
        );
      }
      return Number(e.rows[0].id);
    };
    const long = await add('long', [300, 250, 210, 150, 30, 2]);
    const short = await add('short', [90, 2]);
    const pinned = await add('pinned', [300, 2], true);

    expect(await migrate('0008')).toEqual(['0007_split_overlong_events.sql']);
    const events = await db.query(
      `SELECT id::int, title, summary, source_count, article_count, written_at IS NULL AS unwritten, centroid IS NULL AS no_vector,
              round(extract(epoch FROM now() - last_seen) / 3600)::int AS last_h
       FROM events WHERE id = ANY ($1) ORDER BY id`,
      [[long, short, pinned]],
    );
    const untouched = { title: 'Written', summary: 'About everything', source_count: 0, article_count: 0, unwritten: false, no_vector: false, last_h: 2 };
    expect(events.rows).toEqual([
      { id: long, title: 'long', summary: null, source_count: 3, article_count: 3, unwritten: true, no_vector: true, last_h: 210 },
      { id: short, ...untouched },
      { id: pinned, ...untouched },
    ]);
    // Only what is recent enough to be clustered goes back in the queue.
    expect((await db.query('SELECT url FROM articles WHERE event_id IS NULL ORDER BY id')).rows.map((r) => r.url)).toEqual([
      'https://s.example/long/30',
      'https://s.example/long/2',
    ]);
    expect((await db.query('SELECT dedupe_key FROM jobs')).rows).toEqual([{ dedupe_key: `geo:${long}` }]);
    expect((await db.query('SELECT event_id::int FROM event_activity')).rows).toEqual([{ event_id: long }]);
  });
});
