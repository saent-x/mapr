// Saved events outlive the ingest server's 30 days: it keeps any event marked as pinned. What we
// want pinned is recorded first and confirmed after, so a save works while the server is away.
import type { Env } from './env';
import { archive } from './events';
import { HOUR, log, MINUTE } from './util';

/** Tries come 5, 10, 20… minutes apart, then every 6 hours. After 30 days the event itself is gone. */
const MAX_TRIES = 125;
const wait = (tries: number) => Math.min(6 * HOUR, 5 * MINUTE * 2 ** Math.min(tries, 10));

/** Statement that records whether an event should be pinned, from who has it saved right now. Run it after the change. */
export const markPin = (db: D1Database, eventId: number) =>
  db
    .prepare(
      `INSERT INTO pins (event_id, want) VALUES (?1, EXISTS (SELECT 1 FROM saved WHERE event_id = ?1))
       ON CONFLICT DO UPDATE SET want = excluded.want, tries = 0, next_try = 0`,
    )
    .bind(eventId);

export async function syncPins(env: Env, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare('SELECT event_id, want, tries FROM pins WHERE want <> synced AND tries < ? AND next_try <= ? ORDER BY next_try LIMIT 20')
    .bind(MAX_TRIES, now)
    .all<{ event_id: number; want: number; tries: number }>();
  if (!results.length) return;
  const ingest = archive(env);
  let failed = 0;
  for (const { event_id: id, want, tries } of results) {
    try {
      await ingest.pin(id, want === 1);
      await env.DB.prepare('UPDATE pins SET synced = ? WHERE event_id = ?').bind(want, id).run();
    } catch (err) {
      failed++;
      await env.DB.prepare('UPDATE pins SET tries = tries + 1, next_try = ? WHERE event_id = ?').bind(now + wait(tries), id).run();
      if (failed === 1) log('pin not confirmed', { err }, 'warn');
    }
  }
}
