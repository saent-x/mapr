// Watches: a question that keeps being asked. Places, categories and severity are matched as each
// sync brings news. Free words need meaning, so those watches go through the server's search
// every five minutes and Clef decides on each candidate. An event alerts once per watch.
import type { Env } from './env';
import { archive } from './events';
import { Failure } from './http';
import { hub } from './live';
import { decide } from './model';
import { reserveNeurons } from './quota';
import type { Alert, DeskEvent, Watch } from './types';
import { DAY, HOUR, iso, isoOrNull, log, MINUTE } from './util';

export interface WatchRow {
  id: string;
  user_id: string;
  name: string;
  query: string;
  text: string;
  countries: string;
  categories: string;
  min_severity: number;
  notify: number;
  created_at: number;
  checked_to: number;
  last_match_at: number | null;
}

/** Clef's probability at which an event counts as being about the watch. */
const MATCH = 0.6;
const CHECK_NEURONS = 1.5;
/** Cosine similarity below which an event cannot be about the watch. True matches start near 0.45; half of all news is under 0.3. */
const NEAR = 0.42;
const CANDIDATES = 50;
export const ALERT_TTL = 30 * DAY;

export const toWatch = (r: WatchRow): Watch => ({
  id: r.id,
  name: r.name,
  query: r.query,
  text: r.text,
  countries: JSON.parse(r.countries),
  categories: JSON.parse(r.categories),
  min_severity: r.min_severity,
  notify: r.notify === 1,
  created_at: iso(r.created_at),
  last_match_at: isoOrNull(r.last_match_at),
});

/** The watch's filters, free words aside. News from before the watch was made does not count. */
export function fits(w: WatchRow, e: DeskEvent): boolean {
  const countries = JSON.parse(w.countries) as string[];
  const categories = JSON.parse(w.categories) as string[];
  return (
    (!countries.length || (e.country !== null && countries.includes(e.country))) &&
    (!categories.length || (e.category !== null && categories.includes(e.category))) &&
    (e.severity ?? 0) >= w.min_severity &&
    Date.parse(e.last_seen) >= w.created_at - HOUR
  );
}

/** Store the matches and tell the users' open desks. */
async function raise(env: Env, matches: Array<{ watch: WatchRow; event: DeskEvent }>, now: number): Promise<number> {
  const live = hub(env);
  let raised = 0;
  for (let i = 0; i < matches.length; i += 50) {
    const batch = matches.slice(i, i + 50).map((m) => ({ ...m, id: crypto.randomUUID() }));
    const inserted = await env.DB.batch<{ id: string }>(
      batch.map((m) =>
        env.DB.prepare('INSERT INTO alerts (id, user_id, watch_id, event_id, event, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id').bind(
          m.id,
          m.watch.user_id,
          m.watch.id,
          m.event.id,
          JSON.stringify(m.event),
          now,
        ),
      ),
    );
    const fresh = batch.filter((_, j) => inserted[j]!.results.length > 0);
    if (!fresh.length) continue;
    raised += fresh.length;
    await env.DB.batch([...new Set(fresh.map((m) => m.watch.id))].map((id) => env.DB.prepare('UPDATE watches SET last_match_at = ? WHERE id = ?').bind(now, id)));
    await Promise.all(
      fresh.map((m) => {
        const alert: Alert = { id: m.id, watch_id: m.watch.id, watch_name: m.watch.name, event: m.event, created_at: iso(now), read_at: null };
        return live.toUser(m.watch.user_id, { type: 'alert', alert });
      }),
    );
  }
  return raised;
}

/** Bring the copies in alerts and saved events up to date: the English headline and the summary arrive minutes after the news. */
async function refreshCopies(db: D1Database, events: string[]): Promise<void> {
  for (let i = 0; i < events.length; i += 500) {
    const page = `[${events.slice(i, i + 500).join(',')}]`;
    await db.batch(
      ['alerts', 'saved'].map((table) =>
        db
          .prepare(
            `WITH news AS MATERIALIZED (SELECT json_extract(value, '$.id') AS id, value AS event FROM json_each(?))
             UPDATE ${table} SET event = (SELECT news.event FROM news WHERE news.id = ${table}.event_id) WHERE event_id IN (SELECT id FROM news)`,
          )
          .bind(page),
      ),
    );
  }
}

/** Check new and changed events against the watches that are filters only. */
export async function matchFilters(env: Env, now: number): Promise<number> {
  const live = hub(env);
  const news = await live.unmatched();
  if (!news.events.length) return 0;
  await refreshCopies(env.DB, news.events);
  const { results } = await env.DB.prepare("SELECT * FROM watches WHERE notify = 1 AND text = ''").all<WatchRow>();
  const events = results.length ? news.events.map((e) => JSON.parse(e) as DeskEvent) : [];
  const raised = await raise(
    env,
    results.flatMap((watch) => events.filter((e) => fits(watch, e)).map((event) => ({ watch, event }))),
    now,
  );
  await live.matched(news.seq);
  return raised;
}

/** Check news since the last round against the watches with free words. */
export async function matchText(env: Env, now: number): Promise<number> {
  const { results } = await env.DB.prepare("SELECT * FROM watches WHERE notify = 1 AND text <> '' ORDER BY checked_to LIMIT 50").all<WatchRow>();
  const ingest = archive(env);
  let raised = 0;
  for (const w of results) {
    try {
      const { events } = await ingest.search({
        q: w.text,
        countries: JSON.parse(w.countries),
        categories: JSON.parse(w.categories),
        minSeverity: w.min_severity,
        // Overlap: an event scored while the last round ran is not missed. watch_checks stops repeats.
        changedSince: w.checked_to - 2 * MINUTE,
        limit: CANDIDATES,
        sources: 2,
      });
      const open = events.filter((e) => e.score >= NEAR && fits(w, e));
      const seen = open.length
        ? new Set(
            (await env.DB.prepare(`SELECT event_id FROM watch_checks WHERE watch_id = ? AND event_id IN (${open.map(() => '?').join(',')})`).bind(w.id, ...open.map((e) => e.id)).all<{ event_id: number }>()).results.map(
              (r) => r.event_id,
            ),
          )
        : new Set<number>();
      for (const { score: _, sources, ...event } of open) {
        if (seen.has(event.id)) continue;
        const settle = await reserveNeurons(env.DB, 'watch', CHECK_NEURONS, now);
        const { yes, neurons } = await decide(
          env,
          { event: event.title, summary: event.summary ?? undefined, place: event.place ?? undefined, country: event.country ?? undefined, headlines: sources?.map((s) => s.title) },
          `Is this event about: ${w.text}?`,
        );
        await settle(neurons);
        await env.DB.prepare('INSERT OR IGNORE INTO watch_checks (watch_id, event_id, at) VALUES (?, ?, ?)').bind(w.id, event.id, now).run();
        if (yes >= MATCH) raised += await raise(env, [{ watch: w, event }], now);
      }
      await env.DB.prepare('UPDATE watches SET checked_to = ? WHERE id = ?').bind(now, w.id).run();
    } catch (err) {
      // checked_to stays put, so the next round covers the same news again: held, not skipped.
      if (err instanceof Failure && err.code === 'ai_paused') return raised;
      log('watch check failed', { watch: w.id, err }, 'warn');
    }
  }
  return raised;
}
