// The queries behind the private API. DeskEvent is an event as lists show it; the detail adds the
// reports it rests on. Contract: v2/web/API.md, part A.

import { toVector, withTx, type Db, type Queryable } from '../db.js';
import type { Embedder } from '../embed/client.js';
import { DOWN_AFTER } from '../ingest/poller.js';

type Row = Record<string, unknown>;

/** Columns of a DeskEvent, from `events e` joined to `event_activity ea`. */
const DESK = `
  e.id, e.title, e.summary, e.first_seen, e.last_seen, ea.updated_at, e.severity, e.severity_conf, e.relevant, e.relevance_conf,
  e.category, e.place, e.country, e.lat, e.lon, e.geo_precision, e.source_count, e.article_count,
  COALESCE((SELECT array_agg(DISTINCT s.region ORDER BY s.region) FROM event_sources es JOIN sources s ON s.id = es.source_id
            WHERE es.event_id = e.id AND s.region ~ '^[A-Z]{2}$'), '{}') AS regions`;

/** The newest reports of event `e`, at most `limit`; with `distinct`, one per outlet. */
const sourcesOf = (limit: string, distinct = false) => `
  COALESCE((
    SELECT json_agg(json_build_object(
             'source_id', x.source_id, 'source', x.source, 'region', x.region, 'url', x.url,
             'title', x.title, 'published_at', x.published_at, 'span', x.span) ORDER BY x.published_at DESC NULLS LAST, x.url)
    FROM (SELECT * FROM (
            SELECT ${distinct ? 'DISTINCT ON (es.outlet)' : ''}
                   es.source_id, es.outlet AS source, s.region, es.url, es.title, es.published_at, es.span
            FROM event_sources es JOIN sources s ON s.id = es.source_id
            WHERE es.event_id = e.id
            ORDER BY ${distinct ? 'es.outlet, ' : ''}es.published_at DESC NULLS LAST, es.url) y
          ORDER BY y.published_at DESC NULLS LAST, y.url LIMIT ${limit}) x), '[]'::json) AS sources`;

const withId = (r: Row): Row => ({ ...r, id: Number(r.id) });

export interface EventCursor {
  /** ISO 8601 UTC with microseconds, as Postgres stores it; milliseconds would repeat the last row. */
  at: string;
  id: number;
}

/** Opaque paging cursor: "<updated_at ISO>~<event id>". */
export function encodeCursor(c: EventCursor): string {
  return `${c.at}~${c.id}`;
}

const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

export function decodeCursor(raw: string): EventCursor | null {
  const [at, id] = raw.split('~');
  const n = Number(id);
  if (!at || !CURSOR_AT.test(at) || Number.isNaN(Date.parse(at.replace(/(\.\d{3})\d+Z$/, '$1Z'))) || !Number.isInteger(n)) return null;
  return { at, id: n };
}

const MAX_LISTED_SOURCES = 100;

/**
 * The time before which every change is visible. A change carries the start time of its transaction, so
 * one that is still open could commit behind a cursor that has already passed it. This must be asked
 * before, and apart from, the query that uses it, whose view of the data would else be the older one.
 */
async function settledBefore(db: Db): Promise<string> {
  const r = await db.query<{ at: string }>(
    `SELECT least(min(xact_start), now() - interval '1 second')::text AS at FROM pg_stat_activity
     WHERE datname = current_database() AND application_name = current_setting('application_name') AND pid <> pg_backend_pid()`,
  );
  return r.rows[0]!.at;
}

/**
 * Events changed after the cursor, oldest change first, so paging forward never skips a row. An event
 * that became part of another comes once more, not relevant, with `merged_into` saying which.
 */
export async function changedEvents(db: Db, after: EventCursor, limit: number): Promise<{ events: Row[]; next: EventCursor }> {
  const before = await settledBefore(db);
  const r = await db.query(
    `SELECT to_char(ea.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
            e.id, e.merged_into, e.title, e.title_original, e.summary, e.first_seen, e.last_seen, ea.updated_at,
            e.severity, e.severity_conf, e.relevant, e.relevance_conf, e.category, e.place, e.country, e.lat, e.lon, e.geo_precision,
            e.facts, e.source_count, e.article_count, e.triaged_at, e.pinned, ${sourcesOf(String(MAX_LISTED_SOURCES))}
     FROM event_activity ea JOIN events e ON e.id = ea.event_id
     WHERE (ea.updated_at, ea.event_id) > ($1::timestamptz, $2) AND ea.updated_at < $4
     ORDER BY ea.updated_at, ea.event_id
     LIMIT $3`,
    [after.at, after.id, limit, before],
  );
  const last = r.rows.at(-1);
  return {
    events: r.rows.map(({ cursor_at: _, ...row }) => ({ ...withId(row), merged_into: row.merged_into && Number(row.merged_into) })),
    next: last ? { at: last.cursor_at, id: Number(last.id) } : after,
  };
}

/** One event with its newest 100 reports, and the events most like it. A merged event answers as the one it became. */
export async function eventDetail(db: Db, requested: number): Promise<{ event: Row; related: Row[] } | null> {
  const m = await db.query('SELECT coalesce(merged_into, id) AS id FROM events WHERE id = $1', [requested]);
  if (!m.rows[0]) return null;
  const id = Number(m.rows[0].id);
  const [event, related] = await Promise.all([
    db.query(
      `SELECT ${DESK}, e.title_original, e.facts, e.triaged_at, e.pinned, ${sourcesOf(String(MAX_LISTED_SOURCES))}
       FROM events e JOIN event_activity ea ON ea.event_id = e.id WHERE e.id = $1 AND e.relevant`,
      [id],
    ),
    db.query(
      `SELECT ${DESK}
       FROM (SELECT id, centroid <=> (SELECT centroid FROM events WHERE id = $1) AS distance
             FROM events WHERE relevant ORDER BY 2 LIMIT 7) near
       JOIN events e ON e.id = near.id JOIN event_activity ea ON ea.event_id = e.id
       WHERE e.id <> $1 AND near.distance < 0.5
       ORDER BY near.distance LIMIT 6`,
      [id],
    ),
  ]);
  return event.rows[0] ? { event: withId(event.rows[0]), related: related.rows.map(withId) } : null;
}

export interface EventFilter {
  countries: string[];
  categories: string[];
  minSeverity: number | null;
  since: Date | null;
  until: Date | null;
  changedSince: Date | null;
}

/** WHERE conditions for relevant events, and their parameters. */
function where(f: EventFilter): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const cond = ['e.relevant'];
  const add = (sql: string, v: unknown) => cond.push(sql.replace('?', `$${params.push(v)}`));
  if (f.countries.length) add('e.country = ANY(?::text[])', f.countries);
  if (f.categories.length) add('e.category = ANY(?::text[])', f.categories);
  if (f.minSeverity !== null) add('e.severity >= ?', f.minSeverity);
  if (f.since) add('e.last_seen >= ?', f.since);
  if (f.until) add('e.last_seen < ?', f.until);
  if (f.changedSince) add('EXISTS (SELECT 1 FROM event_activity a WHERE a.event_id = e.id AND a.updated_at >= ?)', f.changedSince);
  return { sql: cond.join(' AND '), params };
}

const RRF_K = 60;
const CANDIDATES = 100;
const STOP = new Set(
  'a an and are as at be been by did do does for from had has have how in is it its me of on or that the their there this to was were what when where which who why will with about any happening latest news tell'.split(' '),
);

/** The words worth matching literally. */
export function keywords(q: string): string {
  const words = q.split(/[\s,.;:!?"()]+/).filter((w) => w && !STOP.has(w.toLowerCase()));
  return words.join(' ');
}

export interface SearchParams extends EventFilter {
  q: string;
  limit: number;
  /** Attach this many of the newest reports, from distinct outlets. */
  sources: number;
}

/**
 * Relevant events for a query, best first: by meaning (any language) and by word, each ranking the
 * top 100, fused by reciprocal rank. `score` is the cosine similarity. Without a query, the newest.
 */
export async function searchEvents(db: Db, embedder: Embedder, p: SearchParams, signal?: AbortSignal): Promise<Row[]> {
  const w = where(p);
  const select = (score: string, from: string, order: string, params: unknown[]) => {
    const extra = p.sources > 0 ? `, ${sourcesOf(`$${params.push(p.sources)}`, true)}` : '';
    return `SELECT ${DESK}, ${score} AS score${extra}
            FROM ${from} JOIN event_activity ea ON ea.event_id = e.id ORDER BY ${order} LIMIT $${params.push(p.limit)}`;
  };
  if (!p.q) {
    const params = [...w.params];
    const n = params.push(p.limit);
    const r = await db.query(
      select('0', `(SELECT * FROM events e WHERE ${w.sql} ORDER BY e.last_seen DESC, e.id DESC LIMIT $${n}) e`, 'e.last_seen DESC, e.id DESC', params),
      params,
    );
    return r.rows.map(withId);
  }

  const [vec] = await embedder.embed([p.q], signal, 'query');
  const words = keywords(p.q);
  const params: unknown[] = [...w.params];
  const v = `$${params.push(toVector(vec!))}::halfvec`;
  const k = `$${params.push(words)}`;
  const byMeaning = `SELECT e.id FROM events e WHERE ${w.sql} ORDER BY e.centroid <=> ${v} LIMIT ${CANDIDATES}`;
  const byWord = `
    SELECT e.id FROM events e
    WHERE ${w.sql} AND (e.title ||| ${k}::text::pdb.boost(2) OR e.title_original ||| ${k}::text OR e.summary ||| ${k}::text OR e.place ||| ${k}::text::pdb.boost(2))
    ORDER BY pdb.score(e.id) DESC LIMIT ${CANDIDATES}`;
  const sql = `
    WITH fused AS (
      SELECT id, sum(1.0 / (${RRF_K} + rank)) AS rrf FROM (
        SELECT id, row_number() OVER () AS rank FROM (${byMeaning}) m
        ${words ? `UNION ALL SELECT id, row_number() OVER () FROM (${byWord}) k` : `UNION ALL SELECT NULL::bigint, 0 WHERE ${k}::text IS NULL`}
      ) ranked GROUP BY id)
    ${select(`1 - (e.centroid <=> ${v})`, 'fused JOIN events e ON e.id = fused.id', 'fused.rrf DESC, e.id DESC', params)}`;
  const rows = await withTx(db, async (tx) => {
    // Keep walking the vector index until enough rows pass the filters. ParadeDB 0.26.3 fails ("bitmap
    // intersection stream claimed twice") on one search in ten over the last days while events change.
    await tx.query(
      `SET LOCAL hnsw.iterative_scan = strict_order; SET LOCAL hnsw.ef_search = ${CANDIDATES}; SET LOCAL paradedb.enable_bitmap_intersection = off`,
    );
    return (await tx.query(sql, params)).rows;
  });
  return rows.map(withId);
}

/** The weightiest events of a period: severity first, then how widely reported; returned oldest first. */
export async function eventHistory(db: Db, f: EventFilter, limit: number): Promise<{ events: Row[]; truncated: boolean }> {
  const w = where(f);
  const r = await db.query(
    `SELECT ${DESK}
     FROM (SELECT * FROM events e WHERE ${w.sql}
           ORDER BY e.severity DESC NULLS LAST, e.source_count DESC, e.last_seen DESC LIMIT $${w.params.length + 1}) e
     JOIN event_activity ea ON ea.event_id = e.id`,
    [...w.params, limit + 1],
  );
  const truncated = r.rows.length > limit;
  const events = r.rows.slice(0, limit).map(withId);
  events.sort((a, b) => (a.last_seen as Date).getTime() - (b.last_seen as Date).getTime());
  return { events, truncated };
}

/** Pinned events outlive the retention period. */
export async function setPinned(q: Queryable, id: number, pinned: boolean): Promise<boolean> {
  const r = await q.query('UPDATE events SET pinned = $2 WHERE id = (SELECT coalesce(merged_into, id) FROM events WHERE id = $1)', [id, pinned]);
  return (r.rowCount ?? 0) > 0;
}

/** Slow: the last poll failed, or a feed that answers has brought nothing for three days. */
const STATUS = `
  CASE WHEN NOT s.enabled THEN 'off'
       WHEN s.last_ok_at IS NULL AND s.fail_count = 0 THEN 'slow'
       WHEN s.last_ok_at IS NULL OR s.fail_count >= ${DOWN_AFTER} THEN 'down'
       WHEN s.fail_count > 0 OR COALESCE(a.newest, '-infinity') < now() - interval '3 days' THEN 'slow'
       ELSE 'ok' END`;

const SOURCES = `
  FROM sources s LEFT JOIN (
    SELECT source_id, max(fetched_at) AS newest,
           count(*) FILTER (WHERE fetched_at > now() - interval '24 hours')::int AS articles_24h,
           count(DISTINCT event_id) FILTER (WHERE fetched_at > now() - interval '24 hours')::int AS events_24h
    FROM articles GROUP BY source_id) a ON a.source_id = s.id`;

export async function listSources(q: Queryable): Promise<Row[]> {
  const r = await q.query(
    `SELECT s.id, s.name, s.region, s.category, s.url, s.enabled, s.last_ok_at,
            COALESCE(a.articles_24h, 0) AS articles_24h, COALESCE(a.events_24h, 0) AS events_24h, ${STATUS} AS status
     ${SOURCES} ORDER BY s.name`,
  );
  return r.rows;
}

/** What an operator, or a stale-data warning, needs to know. */
export async function pipelineStatus(q: Queryable): Promise<Row> {
  const r = await q.query(
    `SELECT
       (SELECT max(fetched_at) FROM articles) AS last_article_at,
       (SELECT max(updated_at) FROM event_activity) AS last_event_at,
       (SELECT json_build_object(
          'articles', (SELECT count(*) FROM articles WHERE fetched_at > now() - interval '24 hours'),
          'events', count(*), 'triaged', count(*) FILTER (WHERE triaged_at IS NOT NULL),
          'relevant', count(*) FILTER (WHERE relevant), 'written', count(*) FILTER (WHERE written_at IS NOT NULL),
          'placed', count(*) FILTER (WHERE relevant AND lat IS NOT NULL AND geo_precision <> 'source'))
        FROM events WHERE merged_into IS NULL AND last_seen > now() - interval '24 hours') AS last_24h,
       (SELECT json_object_agg(kind, n) FROM (
          SELECT kind, json_build_object('waiting', count(*) FILTER (WHERE attempts < 8), 'failed', count(*) FILTER (WHERE attempts >= 8)) AS n
          FROM jobs GROUP BY kind) k) AS queue,
       (SELECT json_object_agg(status, n) FROM (SELECT ${STATUS} AS status, count(*) AS n ${SOURCES} GROUP BY 1) f) AS sources,
       (SELECT json_object_agg(name, metrics || jsonb_build_object('trained_at', trained_at)) FROM models) AS models`,
  );
  return r.rows[0]!;
}
