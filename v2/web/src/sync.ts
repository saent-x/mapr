import type { EventsPage, Ingest, PageQuery } from './ingest';
import type { Applied, Change } from './live';
import type { MaprEvent } from './types';
import { WINDOW_MS } from './window';

type Eventually<T> = T | Promise<T>;

export interface SyncDeps {
  ingest: Pick<Ingest, 'events'>;
  hub: { cursor(): Eventually<string | null>; apply(change: Change): Eventually<Applied> };
  now: number;
  pageLimit?: number;
  /** Upper bound on pages per run, so one tick stays well inside the cron's limits. */
  maxPages?: number;
}

export interface SyncResult {
  pages: number;
  received: number;
  /** Events that entered the window or changed in it, as the ingest server sent them. */
  changed: MaprEvent[];
  removed: number;
  /** Pages were left for the next run. */
  more: boolean;
}

/** Cursor format is "<updated_at ISO, up to microseconds>~<id>"; only its time is read here. */
export function cursorTime(cursor: string): number {
  return Date.parse((cursor.split('~')[0] ?? '').replace(/(\.\d{3})\d+Z$/, '$1Z'));
}

/**
 * One cron tick: page /v1/events from the hub's cursor and hand each page to the hub, which
 * stores it with its cursor and tells the open desks. A run that fails half way keeps the
 * pages it got through and the next one carries on from there.
 */
export async function runSync({ ingest, hub, now, pageLimit = 500, maxPages = 20 }: SyncDeps): Promise<SyncResult> {
  let cursor = await hub.cursor();
  // A cursor older than the window would replay events we would drop anyway: restart at the window edge.
  if (cursor && !(cursorTime(cursor) >= now - WINDOW_MS)) cursor = null;

  const changed = new Map<number, MaprEvent>();
  const out: SyncResult = { pages: 0, received: 0, changed: [], removed: 0, more: true };

  while (out.more && out.pages < maxPages) {
    const q: PageQuery = cursor ? { after: cursor } : { since: new Date(now - WINDOW_MS).toISOString() };
    const page: EventsPage = await ingest.events(q, pageLimit);
    out.pages++;
    out.received += page.events.length;
    out.more = page.more && page.events.length > 0;
    cursor = page.next;

    const upsert = page.events.filter((e) => e.relevant === true);
    // Unscored events wait for their verdict; one that was relevant and no longer is has to go.
    const drop = page.events.filter((e) => e.relevant !== true).map((e) => e.id);
    const r = await hub.apply({ upsert, drop, cursor, now });
    const ids = new Set(r.changed);
    for (const e of upsert) if (ids.has(e.id)) changed.set(e.id, e);
    out.removed += r.removed;
  }
  out.changed = [...changed.values()];
  return out;
}
