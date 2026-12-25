import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type { Logger } from './log.js';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(databaseUrl: string, max = 10): Db {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: 'mapr-ingestor',
    // pg_search tries to take over every join with LIMIT, and warns each time it cannot take over a scan.
    options: '-c paradedb.enable_join_custom_scan=off -c paradedb.planner_warnings=off',
  });
  // An idle client error (db restart) must not crash the process.
  pool.on('error', () => {});
  return pool;
}

export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Tell the Worker the event changed: its cursor follows event_activity. */
export async function touchEvent(q: Queryable, eventId: number): Promise<void> {
  await q.query(
    `INSERT INTO event_activity (event_id, updated_at) VALUES ($1, now())
     ON CONFLICT (event_id) DO UPDATE SET updated_at = now()`,
    [eventId],
  );
}

/** pgvector literal, for vector and halfvec parameters. */
export function toVector(v: ArrayLike<number>): string {
  let s = '[';
  for (let i = 0; i < v.length; i++) s += (i ? ',' : '') + (Number.isFinite(v[i]) ? +v[i]!.toPrecision(6) : 0);
  return s + ']';
}

const HALF = (() => {
  // Every half-precision value, so decoding 1024 of them is 1024 lookups.
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const exp = (h >> 10) & 31;
    const frac = h & 1023;
    const mag = exp === 0 ? frac * 2 ** -24 : exp === 31 ? (frac ? NaN : Infinity) : (1 + frac / 1024) * 2 ** (exp - 15);
    t[h] = h & 0x8000 ? -mag : mag;
  }
  return t;
})();

/** Decode halfvec_send(): int16 dimensions, int16 unused, then big-endian half floats. */
export function fromHalfvec(b: Buffer): Float32Array {
  const n = b.readInt16BE(0);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = HALF[b.readUInt16BE(4 + 2 * i)]!;
  return out;
}

/**
 * Apply additive migrations (0002 and later) that docker-entrypoint-initdb.d
 * did not run because the database already existed. 0001 is the base schema
 * and is never re-applied here. Applied files are recorded in mapr_migrations;
 * files must be idempotent because initdb may already have run them once.
 */
export async function applyMigrations(db: Db, dir: string, logger?: Logger): Promise<string[]> {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f) && !f.startsWith('0001_')).sort();
  } catch {
    logger?.warn('migrations dir not found; skipping', { dir });
    return [];
  }
  const applied: string[] = [];
  await withTx(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query(
      'CREATE TABLE IF NOT EXISTS mapr_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await tx.query<{ name: string }>('SELECT name FROM mapr_migrations')).rows.map((r) => r.name),
    );
    for (const f of files) {
      if (done.has(f)) continue;
      await tx.query(readFileSync(path.join(dir, f), 'utf8'));
      await tx.query('INSERT INTO mapr_migrations (name) VALUES ($1)', [f]);
      applied.push(f);
    }
  });
  if (applied.length) logger?.info('migrations applied', { applied });
  return applied;
}
