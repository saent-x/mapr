// The desk's rolling window, and how events are cut down for lists. Used by the Worker and the page.
import type { Cited, DeskEvent, EventSource, MaprEvent } from './types';

export const WINDOW_MS = 24 * 3_600_000;

const ts = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);

/** Reported within the last 24 hours. A late change to an old story (a new score, say) does not bring it back. */
export const isFresh = (e: Pick<DeskEvent, 'last_seen'>, now: number): boolean => ts(e.last_seen) >= now - WINDOW_MS;

/** Most severe first (unscored last), then most reported, then newest. */
export const byWeight = (a: DeskEvent, b: DeskEvent): number =>
  (b.severity ?? 0) - (a.severity ?? 0) || b.source_count - a.source_count || ts(b.last_seen) - ts(a.last_seen) || b.id - a.id;

/** The countries the outlets report from. Some feeds cover the world and name none. */
export const regionsOf = (sources: EventSource[]): string[] => [...new Set(sources.map((s) => s.region?.toUpperCase()).filter((r): r is string => !!r && /^[A-Z]{2}$/.test(r)))].sort();

/** Drop the sources and the other detail-only fields. */
export function toDesk(e: MaprEvent): DeskEvent {
  const { sources: _s, facts: _f, triaged_at: _t, pinned: _p, ...rest } = e;
  return rest;
}

/** Up to `max` sources, one per outlet, newest first. */
export function distinctSources(sources: EventSource[], max: number): Array<Omit<EventSource, 'source_id'>> {
  const seen = new Set<string>();
  const out: Array<Omit<EventSource, 'source_id'>> = [];
  for (const { source_id: _, ...s } of [...sources].sort((a, b) => ts(b.published_at) - ts(a.published_at))) {
    if (seen.has(s.source)) continue;
    seen.add(s.source);
    out.push(s);
    if (out.length === max) break;
  }
  return out;
}

export const toCited = (e: DeskEvent & { sources?: EventSource[] }): Cited => ({
  id: e.id,
  title: e.title,
  place: e.place,
  country: e.country,
  severity: e.severity,
  category: e.category,
  last_seen: e.last_seen,
  source_count: e.source_count,
  sources: distinctSources(e.sources ?? [], 3),
  lat: e.lat,
  lon: e.lon,
  geo_precision: e.geo_precision ?? null,
});
