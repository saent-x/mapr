import type { Queryable } from '../db.js';

export const MAX_ATTEMPTS = 8;

/**
 * Queue a job, once per dedupe key: queueing it again raises its priority, gives a job that had used up
 * its attempts another go, and has a job that is running run once more. Finished jobs are deleted.
 */
export async function enqueue(q: Queryable, kind: string, payload: unknown, dedupeKey: string, priority = 0): Promise<void> {
  await q.query(
    `INSERT INTO jobs (kind, payload, dedupe_key, priority) VALUES ($1, $2, $3, $4)
     ON CONFLICT (dedupe_key) DO UPDATE SET
       priority = GREATEST(jobs.priority, EXCLUDED.priority),
       again = jobs.locked_at IS NOT NULL,
       attempts = CASE WHEN jobs.attempts >= $5 AND jobs.locked_at IS NULL THEN 0 ELSE jobs.attempts END`,
    [kind, JSON.stringify(payload), dedupeKey, priority, MAX_ATTEMPTS],
  );
}

/** Exponential backoff: base * 2^(attempt-1), capped. `attempt` counts from 1. */
export function backoffMs(attempt: number, baseMs = 30_000, maxMs = 6 * 3_600_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

export interface EventJob {
  event_id: number;
}

/** An event is looked at again once twice as many outlets report it (and at least three). */
export function grown(now: number, before: number | null): boolean {
  return now >= Math.max(3, 2 * (before ?? 1)) && now > (before ?? 0);
}

const breadth = (sources: number) => 1 + Math.log2(Math.max(1, sources)) / 2;

/**
 * The daily AI budget may not cover every new event, so the order decides what the desk shows:
 * likely relevant first, then widely reported. The guess (triage/prior.ts) only orders; Clef judges.
 */
export function triagePriority(pRelevant: number | null, sources: number): number {
  return Math.round(1000 * (pRelevant ?? 0.5) * breadth(sources));
}

export const enqueueTriage = (q: Queryable, id: number, pRelevant: number | null, sources: number) =>
  enqueue(q, 'triage', { event_id: id }, `triage:${id}`, triagePriority(pRelevant, sources));

export const enqueueGeocode = (q: Queryable, id: number, sources = 1) =>
  enqueue(q, 'geocode', { event_id: id }, `geo:${id}`, sources);

export const enqueueWrite = (q: Queryable, id: number, sources: number, severity = 1) =>
  enqueue(q, 'write', { event_id: id }, `write:${id}`, Math.round(100 * severity * breadth(sources)));

/** Delete queued jobs whose event is gone or too old for them: they would only be skipped. */
export async function dropAgedJobs(q: Queryable, kind: string, maxAgeHours: number): Promise<number> {
  const r = await q.query(
    `DELETE FROM jobs j
     WHERE j.kind = $1 AND j.locked_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM events e
         WHERE e.id = (j.payload->>'event_id')::bigint AND e.last_seen > now() - make_interval(hours => $2))`,
    [kind, maxAgeHours],
  );
  return r.rowCount ?? 0;
}
