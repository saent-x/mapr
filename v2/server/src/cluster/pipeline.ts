// Articles -> events. Runs over articles that have no event yet, in id order: embed title and lead,
// find the active event they are most like on average (cluster/index.ts), join it or start a new one.
//
// Each article is saved in one transaction, and the in-memory index only learns what was committed,
// so a crash or a repeated run never counts an article twice.

import { touchEvent, toVector, withTx, type Db, type Queryable, type Tx } from '../db.js';
import { embedText, type Embedder } from '../embed/client.js';
import { enqueueTriage, enqueueWrite } from '../jobs/queue.js';
import type { Logger } from '../log.js';
import type { Prior } from '../triage/prior.js';
import type { EventIndex, EventVector } from './index.js';

export interface ClusterStats {
  created: number;
  joined: number;
  merged: number;
  skipped: number;
  failed: number;
}

interface PendingArticle {
  id: number;
  sourceId: number;
  outlet: string;
  url: string;
  title: string;
  lead: string | null;
  publishedAt: Date | null;
  fetchedAt: Date;
}

/** Articles fetched longer ago than this are no longer clustered. */
const PENDING_MAX_AGE_HOURS = 48;
export const SPAN_CHARS = 300;

export function spanOf(lead: string | null): string | null {
  if (!lead) return null;
  const cps = Array.from(lead);
  return cps.length <= SPAN_CHARS ? lead : cps.slice(0, SPAN_CHARS).join('');
}

/** Story time of an article: its publication date, else when we fetched it; never in the future. */
function storyTime(a: PendingArticle, now = new Date()): Date {
  const t = a.publishedAt ?? a.fetchedAt;
  return t.getTime() > now.getTime() ? now : t;
}

async function loadPending(q: Queryable, limit: number, exclude: number[]): Promise<PendingArticle[]> {
  const r = await q.query(
    `SELECT id, source_id, outlet, url, title, lead, published_at, fetched_at
     FROM articles
     WHERE event_id IS NULL AND fetched_at > now() - make_interval(hours => $2) AND NOT (id = ANY($3::bigint[]))
     ORDER BY id
     LIMIT $1`,
    [limit, PENDING_MAX_AGE_HOURS, exclude],
  );
  return r.rows.map((x) => ({
    id: Number(x.id),
    sourceId: x.source_id,
    outlet: x.outlet,
    url: x.url,
    title: x.title,
    lead: x.lead,
    publishedAt: x.published_at,
    fetchedAt: x.fetched_at,
  }));
}

/** Lock the article; false if another run already gave it an event. */
async function lockUnclustered(tx: Tx, id: number): Promise<boolean> {
  const r = await tx.query<{ event_id: string | null }>('SELECT event_id FROM articles WHERE id = $1 FOR UPDATE', [id]);
  return r.rows.length === 1 && r.rows[0]!.event_id === null;
}

interface EventState {
  source_count: number;
  relevant: boolean | null;
  relevance_conf: number | null;
  p_relevant: number | null;
  triaged_sources: number | null;
  written_sources: number | null;
}

/** An event is looked at again once twice as many outlets report it (and at least three). */
export function grown(now: number, before: number | null): boolean {
  return now >= Math.max(3, 2 * (before ?? 1)) && now > (before ?? 0);
}

class EventVanished extends Error {
  constructor(readonly eventId: number) {
    super(`event ${eventId} vanished`);
  }
}

/** What an event takes in: one article, or everything of another event. */
interface Intake {
  articles: number;
  first: Date;
  last: Date;
}

/** Update an event's counts, times and vector after its reports changed, and queue what the change calls for. */
async function update(tx: Tx, eventId: number, add: Intake, vec: EventVector): Promise<void> {
  const r = await tx.query<EventState>(
    `UPDATE events SET
       article_count = article_count + $2,
       source_count = (SELECT count(DISTINCT outlet) FROM event_sources WHERE event_id = $1),
       first_seen = LEAST(first_seen, $3),
       last_seen = GREATEST(last_seen, $4),
       centroid = $5::halfvec, cohesion = $6, vec_weight = $7
     WHERE id = $1
     RETURNING source_count, relevant, relevance_conf, p_relevant, triaged_sources, written_sources`,
    [eventId, add.articles, add.first, add.last, toVector(vec.centroid), vec.cohesion, vec.weight],
  );
  const ev = r.rows[0];
  if (!ev) throw new EventVanished(eventId);
  await touchEvent(tx, eventId);

  if (ev.triaged_sources === null) {
    await enqueueTriage(tx, eventId, ev.p_relevant, ev.source_count);
  } else if (grown(ev.source_count, ev.triaged_sources) && (ev.relevant || (ev.relevance_conf ?? 0) < 0.8)) {
    // A clear "no" stands: more outlets on a football match do not make it a security event.
    await enqueueTriage(tx, eventId, 1, ev.source_count);
  }
  if (ev.relevant && grown(ev.source_count, ev.written_sources)) await enqueueWrite(tx, eventId, ev.source_count);
}

export interface ClusterDeps {
  db: Db;
  embedder: Embedder;
  index: EventIndex;
  prior: Prior;
  embedBatch: number;
  log: Logger;
  signal?: AbortSignal;
}

/** Make one event of two that turned out to be the same story. The row that goes says where it went. */
async function mergeTwin(d: ClusterDeps, eventId: number): Promise<boolean> {
  const twin = d.index.twin(eventId);
  if (!twin) return false;
  const vec = d.index.previewMerge(eventId, twin.eventId);
  const merged = await withTx(d.db, async (tx) => {
    // The one people can see stays, else the bigger one.
    const r = await tx.query<{ id: string; article_count: number; first_seen: Date; last_seen: Date; pinned: boolean }>(
      `SELECT id, article_count, first_seen, last_seen, pinned FROM events WHERE id = ANY ($1)
       ORDER BY relevant IS TRUE DESC, source_count DESC, id FOR UPDATE`,
      [[eventId, twin.eventId]],
    );
    const [keep, gone] = r.rows;
    if (!keep || !gone) return null; // one of them expired
    await tx.query(
      `UPDATE event_sources SET event_id = $1
       WHERE event_id = $2 AND url NOT IN (SELECT url FROM event_sources WHERE event_id = $1)`,
      [keep.id, gone.id],
    );
    await tx.query('UPDATE articles SET event_id = $1 WHERE event_id = $2', [keep.id, gone.id]);
    await tx.query(`DELETE FROM jobs WHERE (payload->>'event_id')::bigint = $1 AND locked_at IS NULL`, [gone.id]);
    // Not relevant any more: that is how the desk learns to take it down.
    await tx.query('UPDATE events SET merged_into = $1, relevant = false, pinned = false, centroid = NULL WHERE id = $2', [keep.id, gone.id]);
    await tx.query('UPDATE events SET merged_into = $1 WHERE merged_into = $2', [keep.id, gone.id]);
    await touchEvent(tx, Number(gone.id));
    if (gone.pinned) await tx.query('UPDATE events SET pinned = true WHERE id = $1', [keep.id]);
    await update(tx, Number(keep.id), { articles: gone.article_count, first: gone.first_seen, last: gone.last_seen }, vec);
    return { into: Number(keep.id), from: Number(gone.id) };
  });
  if (!merged) {
    d.index.drop(twin.eventId);
    return false;
  }
  const { into, from } = merged;
  d.index.merge(into, from, vec);
  d.log.debug('events merged', { into, from, similarity: Math.round(twin.similarity * 1000) / 1000 });
  return true;
}

async function clusterOne(d: ClusterDeps, a: PendingArticle, vec: number[]): Promise<'joined' | 'created' | 'merged' | 'skipped'> {
  const at = storyTime(a);
  const match = d.index.nearest(vec, at.getTime(), a.outlet);
  const next = d.index.preview(match?.eventId ?? null, vec, at.getTime());
  const eventId = await withTx(d.db, async (tx) => {
    if (!(await lockUnclustered(tx, a.id))) return null;
    let id = match?.eventId;
    if (id === undefined) {
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO events (title, first_seen, last_seen, p_relevant) VALUES ($1, $2, $2, $3) RETURNING id`,
        [a.title, at, d.prior.relevance(vec)],
      );
      id = Number(ins.rows[0]!.id);
    }
    await tx.query(
      `INSERT INTO event_sources (event_id, source_id, outlet, url, title, published_at, span)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (event_id, url) DO NOTHING`,
      [id, a.sourceId, a.outlet, a.url, a.title, a.publishedAt, spanOf(a.lead)],
    );
    await tx.query('UPDATE articles SET event_id = $2 WHERE id = $1', [a.id, id]);
    await update(tx, id, { articles: 1, first: at, last: at }, next);
    return id;
  });
  if (eventId === null) return 'skipped';
  d.index.commit(eventId, next, at.getTime(), [a.outlet]);
  if (!match) return 'created';
  return (await mergeTwin(d, eventId)) ? 'merged' : 'joined';
}

/** Articles still waiting for an event, and minutes the oldest has waited (0 when none). */
export async function pendingBacklog(q: Queryable): Promise<{ count: number; oldestMin: number }> {
  const r = await q.query<{ count: number; oldest_min: number | null }>(
    `SELECT count(*)::int AS count, floor(extract(epoch FROM now() - min(fetched_at)) / 60)::int AS oldest_min
     FROM articles
     WHERE event_id IS NULL AND fetched_at > now() - make_interval(hours => $1)`,
    [PENDING_MAX_AGE_HOURS],
  );
  return { count: r.rows[0]!.count, oldestMin: r.rows[0]!.oldest_min ?? 0 };
}

/** Cluster every pending article. One pass at a time per index: main.ts serialises the calls. */
export async function clusterPending(d: ClusterDeps): Promise<ClusterStats> {
  const { db, log, signal } = d;
  const stats: ClusterStats = { created: 0, joined: 0, merged: 0, skipped: 0, failed: 0 };
  const failedIds: number[] = [];
  d.index.prune();

  while (!signal?.aborted) {
    const pending = await loadPending(db, d.embedBatch, failedIds);
    if (pending.length === 0) break;
    let vecs: number[][];
    try {
      vecs = await d.embedder.embed(pending.map((a) => embedText(a.title, a.lead)), signal);
    } catch (err) {
      log.warn('embedding failed; articles stay pending', { err, articles: pending.length });
      break;
    }
    for (const [i, a] of pending.entries()) {
      try {
        stats[await clusterOne(d, a, vecs[i]!)]++;
      } catch (err) {
        stats.failed++;
        failedIds.push(a.id);
        if (err instanceof EventVanished) d.index.drop(err.eventId);
        log.error('clustering failed for article', { article_id: a.id, err });
      }
    }
  }
  if (stats.created + stats.joined + stats.merged + stats.failed > 0) log.info('clustered', { ...stats, active_events: d.index.size });
  return stats;
}
