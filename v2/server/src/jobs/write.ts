// Write jobs: the summary writer reads what the outlets filed about a relevant event and gives it an
// English headline, a summary, people, organisations and a place. Runs when an event passes triage
// and again whenever the number of outlets has doubled. Local and free, but slow (10-20 s an event).

import { touchEvent, type Queryable } from '../db.js';
import type { Report, Writer } from '../write/writer.js';
import { enqueueGeocode, grown, type EventJob } from './queue.js';
import type { JobHandler } from './runner.js';

const MAX_REPORTS = 6;
/** Older events are left as they are: nobody is waiting for them. */
export const WRITE_MAX_AGE_HOURS = 72;

/** The newest report of each outlet, those with text first. Posts on social media only when there is room. */
export async function loadReports(q: Queryable, eventId: number): Promise<{ sourceCount: number; reports: Report[] } | null> {
  const e = await q.query<{ source_count: number; written_sources: number | null }>(
    'SELECT source_count, written_sources FROM events WHERE id = $1 AND relevant AND last_seen > now() - make_interval(hours => $2)',
    [eventId, WRITE_MAX_AGE_HOURS],
  );
  const ev = e.rows[0];
  if (!ev || (ev.written_sources !== null && !grown(ev.source_count, ev.written_sources))) return null;
  const r = await q.query<{ outlet: string; region: string | null; published_at: Date | null; title: string; text: string | null }>(
    `SELECT outlet, region, published_at, title, text FROM (
       SELECT DISTINCT ON (es.outlet)
              es.outlet, s.region, s.category, es.published_at, es.title, coalesce(a.body_text, es.span) AS text
       FROM event_sources es JOIN sources s ON s.id = es.source_id LEFT JOIN articles a ON a.url = es.url
       WHERE es.event_id = $1
       ORDER BY es.outlet, es.published_at DESC NULLS LAST) newest
     ORDER BY category IS NOT DISTINCT FROM 'social', (text IS NOT NULL) DESC, published_at DESC NULLS LAST LIMIT $2`,
    [eventId, MAX_REPORTS],
  );
  return {
    sourceCount: ev.source_count,
    reports: r.rows.map((x) => ({ outlet: x.outlet, region: x.region, publishedAt: x.published_at, title: x.title, text: x.text })),
  };
}

export function writeHandler(q: Queryable, writer: Writer): JobHandler {
  return {
    kind: 'write',
    async run(job, signal) {
      const id = Number((job.payload as EventJob).event_id);
      const ev = await loadReports(q, id);
      if (!ev?.reports.length) return;
      const w = await writer.write(ev.reports, signal);
      const facts = { people: w.people, orgs: w.orgs, where: { place: w.place, country: w.country } };
      await q.query(
        `UPDATE events SET title_original = coalesce(title_original, title), title = coalesce($2, title), summary = $3, facts = $4,
           written_at = now(), written_sources = $5
         WHERE id = $1 AND merged_into IS NULL`,
        [id, w.headline, w.summary, facts, ev.sourceCount],
      );
      await touchEvent(q, id);
      await enqueueGeocode(q, id, ev.sourceCount);
    },
  };
}
