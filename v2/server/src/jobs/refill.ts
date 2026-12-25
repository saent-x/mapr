// Fill the queue from the events themselves: at start, whatever recent event still misses a step gets
// its job. The queue can therefore be lost, or emptied on purpose, without losing work.

import { fromHalfvec, type Queryable } from '../db.js';
import type { Prior } from '../triage/prior.js';
import { MAX_ATTEMPTS, triagePriority } from './queue.js';
import { WRITE_MAX_AGE_HOURS } from './write.js';

/** Give events that arrived before the relevance model existed their guess. */
async function scoreUnjudged(q: Queryable, prior: Prior, maxAgeHours: number): Promise<void> {
  const r = await q.query<{ id: string; v: Buffer }>(
    `SELECT id, halfvec_send(centroid) AS v FROM events
     WHERE triaged_at IS NULL AND p_relevant IS NULL AND centroid IS NOT NULL AND last_seen > now() - make_interval(hours => $1)`,
    [maxAgeHours],
  );
  const scored = r.rows.map((e) => [e.id, prior.score(fromHalfvec(e.v))] as const).filter(([, p]) => p !== null);
  if (scored.length === 0) return;
  await q.query(
    `UPDATE events e SET p_relevant = x.p FROM unnest($1::bigint[], $2::real[]) AS x(id, p) WHERE e.id = x.id`,
    [scored.map(([id]) => id), scored.map(([, p]) => p)],
  );
}

export async function refillQueue(q: Queryable, prior: Prior, triageMaxAgeHours: number): Promise<number> {
  await q.query('DELETE FROM jobs WHERE attempts >= $1 AND locked_at IS NULL', [MAX_ATTEMPTS]); // another chance for these
  await scoreUnjudged(q, prior, triageMaxAgeHours);
  const queue = async (kind: string, key: string, missing: string, hours: number) => {
    const r = await q.query<{ id: string; p_relevant: number | null; source_count: number }>(
      `SELECT id, p_relevant, source_count FROM events WHERE ${missing} AND last_seen > now() - make_interval(hours => $1)`,
      [hours],
    );
    const ins = await q.query(
      `INSERT INTO jobs (kind, payload, dedupe_key, priority)
       SELECT $1, jsonb_build_object('event_id', x.id), $2 || ':' || x.id, x.priority
       FROM unnest($3::bigint[], $4::int[]) AS x(id, priority)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [kind, key, r.rows.map((e) => e.id), r.rows.map((e) => (kind === 'triage' ? triagePriority(e.p_relevant, e.source_count) : e.source_count))],
    );
    return ins.rowCount ?? 0;
  };
  return (
    (await queue('triage', 'triage', 'triaged_at IS NULL AND merged_into IS NULL', triageMaxAgeHours)) +
    (await queue('geocode', 'geo', 'relevant AND geocoded_at IS NULL', WRITE_MAX_AGE_HOURS)) +
    (await queue('write', 'write', 'relevant AND written_at IS NULL', WRITE_MAX_AGE_HOURS))
  );
}
