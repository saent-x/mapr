// The last migration, on a database that already holds events from before it.
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, createPool, toVector, type Db } from '../../src/db.js';
import { fakeVector } from '../helpers/fakeEmbedder.js';
import { dockerAvailable, MIGRATIONS_DIR, startDb, type TestDb } from '../helpers/pg.js';

describe.skipIf(!dockerAvailable())('migration 0006 on a database in use', () => {
  let tdb: TestDb;
  let db: Db;
  const before = mkdtempSync(path.join(tmpdir(), 'mapr-migrations-'));

  beforeAll(async () => {
    tdb = await startDb();
    db = createPool(tdb.url, 2);
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f < '0006')) cpSync(path.join(MIGRATIONS_DIR, f), path.join(before, f));
    await applyMigrations(db, before);
  });
  afterAll(async () => {
    rmSync(before, { recursive: true });
    await db?.end();
    await tdb?.stop();
  });

  it('keeps what people can see, knows what was judged, and names the outlets', async () => {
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

    expect(await applyMigrations(db, MIGRATIONS_DIR)).toEqual(['0006_one_event_one_story.sql']);
    const events = await db.query('SELECT title, triaged_sources, pg_typeof(centroid)::text AS type FROM events ORDER BY id');
    expect(events.rows).toEqual([
      { title: 'seen', triaged_sources: 3, type: 'halfvec' },
      { title: 'unjudged', triaged_sources: null, type: 'halfvec' },
      { title: 'dismissed', triaged_sources: 3, type: 'halfvec' },
    ]);
    expect((await db.query('SELECT DISTINCT outlet FROM event_sources')).rows).toEqual([{ outlet: 'Saba' }]);
    expect((await db.query('SELECT count(*)::int AS n FROM articles WHERE event_id IS NULL')).rows[0].n).toBe(0); // nothing to cluster again
  });
});
