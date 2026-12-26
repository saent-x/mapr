// Geocode jobs: a relevant event gets its place as soon as triage has passed it, and again once the
// summary writer has read the reports and says where it happened. Local and free (embedder /geocode).

import { touchEvent, type Queryable } from '../db.js';
import type { Geocoder, GeoHint, GeoInput } from '../geo/client.js';
import type { EventJob } from './queue.js';
import type { JobHandler } from './runner.js';

const MAX_TITLES = 8;
const MAX_SPANS = 6;

/** The event's title counts most, then each outlet's headline, then the opening lines. */
export async function loadGeoInput(q: Queryable, eventId: number): Promise<GeoInput | null> {
  const e = await q.query<{ title: string; where: GeoHint | null }>(
    `SELECT coalesce(title_original, title) AS title, facts->'where' AS "where" FROM events WHERE id = $1`,
    [eventId],
  );
  const ev = e.rows[0];
  if (!ev) return null;
  const s = await q.query<{ title: string; span: string | null; region: string | null }>(
    `SELECT es.title, es.span, s.region
     FROM event_sources es JOIN sources s ON s.id = es.source_id
     WHERE es.event_id = $1 ORDER BY es.published_at NULLS LAST, es.url LIMIT 32`,
    [eventId],
  );
  const texts = [{ text: ev.title, weight: 3 }];
  const seen = new Set([ev.title]);
  const add = (text: string | null, weight: number, max: number, count: number): number => {
    if (!text || seen.has(text) || count >= max) return count;
    seen.add(text);
    texts.push({ text, weight });
    return count + 1;
  };
  let titles = 0;
  let spans = 0;
  for (const r of s.rows) titles = add(r.title, 1, MAX_TITLES, titles);
  for (const r of s.rows) spans = add(r.span, 0.5, MAX_SPANS, spans);
  // sources.region is an ISO code for national outlets, a word (GLOBAL, MENA, ...) for the rest.
  const countries = [...new Set(s.rows.map((r) => r.region).filter((c): c is string => !!c && /^[A-Z]{2}$/.test(c) && c !== 'EU'))];
  return { texts, sourceCountries: countries, hint: ev.where };
}

export function geocodeHandler(q: Queryable, geocoder: Geocoder): JobHandler {
  return {
    kind: 'geocode',
    async run(job, signal) {
      const id = Number((job.payload as EventJob).event_id);
      const input = await loadGeoInput(q, id);
      if (!input) return; // event expired
      const g = await geocoder.geocode(input, signal);
      const changed = await q.query(
        `UPDATE events SET place = $2, country = $3, lat = $4, lon = $5, geo_precision = $6, geo_conf = $7, geocoded_at = now()
         WHERE id = $1
           AND (place, country, lat, lon, geo_precision) IS DISTINCT FROM ($2::text, $3::char(2), $4::float8, $5::float8, $6::text)`,
        [id, g.place, g.country, g.lat, g.lon, g.precision, g.confidence],
      );
      if (changed.rowCount) await touchEvent(q, id);
      else await q.query('UPDATE events SET geocoded_at = now() WHERE id = $1', [id]);
    },
  };
}
