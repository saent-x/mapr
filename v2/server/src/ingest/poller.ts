// Feed polling. Each feed has its own pace: busy ones are read every ten minutes, quiet ones hourly,
// and a failing one is left alone for longer each time, up to a day.

import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { gdeltUrl, parseGdelt } from '../feeds/gdelt.js';
import { FeedParseError, parseFeed, type ParsedItem } from '../feeds/parse.js';
import type { Logger } from '../log.js';
import { decodeBody, FetchError, fetchFeed, type FetchOptions, type FetchResult } from '../net/fetcher.js';
import { forEachLimit } from '../util/pool.js';
import { storeItems } from './store.js';

export interface PollConfig {
  concurrency: number;
  timeoutMs: number;
  maxBodyBytes: number;
  maxRedirects: number;
  userAgent: string;
}

export interface PollSummary {
  polled: number;
  failed: number;
  newArticles: number;
}

interface SourceRow {
  id: number;
  name: string;
  url: string;
  kind: 'rss' | 'gdelt';
  etag: string | null;
  last_modified: string | null;
  last_ok_at: Date | null;
  fail_count: number;
  body_hash: string | null;
  interval_min: number | null;
  plain_headers: boolean | null;
}

export interface PollDeps {
  db: Db;
  cfg: PollConfig;
  log: Logger;
  signal?: AbortSignal;
  /** Overrides for tests (dispatcher, resolver). */
  fetchOverrides?: Partial<FetchOptions>;
}

export const MIN_INTERVAL = 10;
export const MAX_INTERVAL = 60;
const FIRST_INTERVAL = 30;
const DAY = 24 * 60;
/** Failures in a row after which a feed counts as down. */
export const DOWN_AFTER = 4;

/** Minutes to the next poll after one that worked, from the last interval and what it brought. */
export function nextInterval(current: number | null, newItems: number): number {
  const factor = newItems >= 3 ? 0.7 : newItems > 0 ? 1 : 1.25;
  return Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, (current ?? FIRST_INTERVAL) * factor));
}

/** Minutes to the next try after `failures` in a row: 30, 60, 120 ... a day; or longer if the site asks for it. */
export function retryDelay(failures: number, retryAfterS = 0): number {
  return Math.min(DAY, Math.max(FIRST_INTERVAL * 2 ** Math.min(10, failures - 1), retryAfterS / 60));
}

async function dueSources(db: Db): Promise<SourceRow[]> {
  const r = await db.query<SourceRow>(
    `SELECT s.id, s.name, s.url, s.kind, s.etag, s.last_modified, s.last_ok_at, s.fail_count, p.body_hash, p.interval_min, p.plain_headers
     FROM sources s LEFT JOIN source_polls p ON p.source_id = s.id
     WHERE s.enabled AND (p.next_poll_at IS NULL OR p.next_poll_at <= now())
     ORDER BY p.next_poll_at NULLS FIRST, s.id`,
  );
  return r.rows;
}

/** Refusals that another set of request headers may get past. */
const HEADER_REFUSALS = new Set([400, 403, 406, 415]);

async function fetchSource(deps: PollDeps, s: SourceRow): Promise<{ res: FetchResult; plain: boolean }> {
  const { cfg } = deps;
  const plain = s.plain_headers ?? false;
  const get = (plainHeaders: boolean) =>
    fetchFeed(s.kind === 'gdelt' ? gdeltUrl(s.url) : s.url, {
      etag: s.etag,
      lastModified: s.last_modified,
      timeoutMs: cfg.timeoutMs,
      maxBytes: cfg.maxBodyBytes,
      maxRedirects: cfg.maxRedirects,
      userAgent: cfg.userAgent,
      plainHeaders,
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...deps.fetchOverrides,
    });
  try {
    return { res: await get(plain), plain };
  } catch (err) {
    if (!(err instanceof FetchError) || !HEADER_REFUSALS.has(err.status ?? 0)) throw err;
    try {
      return { res: await get(!plain), plain: !plain };
    } catch {
      throw err;
    }
  }
}

/** An outlet without a feed we can read is followed through a Google News search of its site. */
const isSiteSearch = (url: string) => /^https:\/\/news\.google\.com\/rss\/search\?q=site:/.test(url);

function parse(s: SourceRow, res: FetchResult): { items: ParsedItem[]; lang: string | null } {
  const text = decodeBody(res.body!, res.contentType);
  if (s.kind === 'gdelt') return { items: parseGdelt(text), lang: null };
  const feed = parseFeed(text, res.finalUrl);
  return isSiteSearch(s.url) ? { ...feed, items: feed.items.map((it) => ({ ...it, outlet: null })) } : feed;
}

async function recordFailure(deps: PollDeps, s: SourceRow, err: unknown): Promise<void> {
  const e = err as Error & { status?: number; retryAfterS?: number };
  const msg = `${e.name === 'Error' ? '' : e.name + ': '}${e.message}`.slice(0, 500);
  const n = s.fail_count + 1;
  await deps.db.query('UPDATE sources SET fail_count = $2, last_error = $3 WHERE id = $1', [s.id, n, msg]);
  await deps.db.query(
    `INSERT INTO source_polls (source_id, last_attempt_at, last_status, next_poll_at)
     VALUES ($1, now(), $2, now() + make_interval(mins => $3))
     ON CONFLICT (source_id) DO UPDATE SET
       last_attempt_at = now(), last_status = EXCLUDED.last_status, next_poll_at = EXCLUDED.next_poll_at`,
    [s.id, e.status ?? null, Math.round(retryDelay(n, e.retryAfterS))],
  );
  const log = deps.log.child({ source_id: s.id, source: s.name });
  if (n === DOWN_AFTER) log.warn('source is down', { failures: n, err: msg });
  else log.debug('source poll failed', { failures: n, err: msg });
}

/** Poll one feed. Returns how many new articles it brought, or null when it failed. */
export async function pollSource(deps: PollDeps, s: SourceRow): Promise<number | null> {
  const { db, log } = deps;
  let res: FetchResult;
  let plain: boolean;
  let hash = s.body_hash;
  let feed: { items: ParsedItem[]; lang: string | null } | null = null;
  try {
    ({ res, plain } = await fetchSource(deps, s));
    if (!res.notModified) {
      hash = createHash('sha256').update(res.body!).digest('hex');
      if (hash !== s.body_hash) feed = parse(s, res);
    }
  } catch (err) {
    if (!deps.signal?.aborted) await recordFailure(deps, s, err);
    return null;
  }
  const inserted = feed
    ? await storeItems(db, s, feed.items, {
        preferHttps: new URL(res.finalUrl).protocol === 'https:',
        lang: feed.lang,
        firstLook: s.last_ok_at === null,
      })
    : 0;
  await db.query(
    `UPDATE sources SET fail_count = 0, last_error = NULL, last_ok_at = now(), etag = $2, last_modified = $3 WHERE id = $1`,
    [s.id, res.etag ?? (res.notModified ? s.etag : null), res.lastModified ?? (res.notModified ? s.last_modified : null)],
  );
  const interval = nextInterval(s.interval_min, inserted);
  await db.query(
    `INSERT INTO source_polls (source_id, last_attempt_at, last_status, body_hash, final_url, interval_min, next_poll_at, plain_headers)
     VALUES ($1, now(), $2, $3, $4, $5, now() + make_interval(secs => $6), $7)
     ON CONFLICT (source_id) DO UPDATE SET
       last_attempt_at = now(), last_status = EXCLUDED.last_status, body_hash = EXCLUDED.body_hash, final_url = EXCLUDED.final_url,
       interval_min = EXCLUDED.interval_min, next_poll_at = EXCLUDED.next_poll_at, plain_headers = EXCLUDED.plain_headers`,
    [s.id, res.status, hash, res.finalUrl, interval, interval * 60, plain],
  );
  if (s.fail_count > 0) log.info('source recovered', { source_id: s.id, source: s.name, after_failures: s.fail_count });
  return inserted;
}

/** Poll every feed that is due. */
export async function pollDue(deps: PollDeps): Promise<PollSummary> {
  const sources = await dueSources(deps.db);
  const sum: PollSummary = { polled: sources.length, failed: 0, newArticles: 0 };
  await forEachLimit(sources, deps.cfg.concurrency, async (s) => {
    if (deps.signal?.aborted) return;
    try {
      const inserted = await pollSource(deps, s);
      if (inserted === null) sum.failed++;
      else sum.newArticles += inserted;
    } catch (err) {
      sum.failed++;
      deps.log.error('poll crashed', { source_id: s.id, source: s.name, err });
    }
  });
  if (sum.polled) deps.log.info('polled', { ...sum });
  return sum;
}
