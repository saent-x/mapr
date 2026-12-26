// Triage jobs: load the event, ask the model (triage/clef.ts), and for what is relevant queue the
// work that makes it presentable. Registered only when Workers AI credentials are set; until then
// the jobs wait in the queue.

import { touchEvent, type Queryable } from '../db.js';
import { enqueueGeocode, enqueueWrite, grown, type EventJob } from '../jobs/queue.js';
import type { JobHandler } from '../jobs/runner.js';

export interface TriageEvent {
  id: number;
  title: string;
  sourceCount: number;
  /** Best guess that the answer is "relevant": the learned prior, or 1 once Clef has said so. */
  pRelevant: number | null;
  sources: Array<{ title: string; span: string | null }>;
}

export interface TriageResult {
  relevant: boolean;
  relevanceConf: number;
  /** The rest is only asked about relevant events. */
  category: string | null;
  severity: number | null; // 1..4
  severityConf: number | null;
}

export interface Triager {
  /** Must record the neurons it spent (recordNeurons). Throw to retry. */
  triage(event: TriageEvent): Promise<TriageResult>;
}

/** Outlets whose words the model reads: the newest report of each. */
const MAX_SOURCES = 8;

/** The event as the model reads it, or null when it is gone, no longer news, or judged on these outlets already. */
export async function loadTriageEvent(q: Queryable, eventId: number, maxAgeHours: number): Promise<TriageEvent | null> {
  const e = await q.query<{ title: string; source_count: number; triaged_sources: number | null; p_relevant: number | null }>(
    `SELECT coalesce(title_original, title) AS title, source_count, triaged_sources, CASE WHEN relevant THEN 1 ELSE p_relevant END AS p_relevant
     FROM events
     WHERE id = $1 AND merged_into IS NULL AND last_seen > now() - make_interval(hours => $2)`,
    [eventId, maxAgeHours],
  );
  const ev = e.rows[0];
  if (!ev || (ev.triaged_sources !== null && !grown(ev.source_count, ev.triaged_sources))) return null;
  const s = await q.query<{ title: string; span: string | null }>(
    `SELECT title, span FROM (
       SELECT DISTINCT ON (es.outlet) es.title, es.span, es.published_at
       FROM event_sources es
       WHERE es.event_id = $1
       ORDER BY es.outlet, es.published_at DESC NULLS LAST) newest
     ORDER BY published_at DESC NULLS LAST LIMIT $2`,
    [eventId, MAX_SOURCES],
  );
  return { id: eventId, title: ev.title, sourceCount: ev.source_count, pRelevant: ev.p_relevant, sources: s.rows };
}

export function triageHandler(q: Queryable, triager: Triager, maxAgeHours: number): JobHandler {
  return {
    kind: 'triage',
    async run(job) {
      const id = Number((job.payload as EventJob).event_id);
      const ev = await loadTriageEvent(q, id, maxAgeHours);
      if (!ev) return;
      const r = await triager.triage(ev);
      const before = await q.query<{ geocoded_at: Date | null; written_at: Date | null }>(
        `UPDATE events SET relevant = $2, relevance_conf = $3, category = $4, severity = $5, severity_conf = $6,
           triaged_at = now(), triaged_sources = $7
         WHERE id = $1 AND merged_into IS NULL RETURNING geocoded_at, written_at`,
        [id, r.relevant, r.relevanceConf, r.category, r.severity, r.severityConf, ev.sourceCount],
      );
      if (!before.rows[0]) return;
      await touchEvent(q, id);
      if (!r.relevant) return;
      if (!before.rows[0].geocoded_at) await enqueueGeocode(q, id, ev.sourceCount);
      if (!before.rows[0].written_at) await enqueueWrite(q, id, ev.sourceCount, r.severity ?? 1);
    },
  };
}
