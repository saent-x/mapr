// Saved events outlive the ingest server's 30 days: it keeps any event marked as pinned. What we
// want pinned is recorded first and confirmed after, so a save works while the server is away.
import type { Env } from './env';
import { Ingest } from './ingest';
import { log } from './util';

/** Give up after about a day of five-minute tries. */
const MAX_TRIES = 300;

/** Statement that records whether an event should be pinned, from who has it saved right now. Run it after the change. */
export const markPin = (db: D1Database, eventId: number) =>
  db
    .prepare(
      `INSERT INTO pins (event_id, want) VALUES (?1, EXISTS (SELECT 1 FROM saved WHERE event_id = ?1))
       ON CONFLICT DO UPDATE SET want = excluded.want, tries = 0`,
    )
    .bind(eventId);

export async function syncPins(env: Env): Promise<void> {
  const { results } = await env.DB.prepare('SELECT event_id, want FROM pins WHERE want <> synced AND tries < ? LIMIT 20').bind(MAX_TRIES).all<{ event_id: number; want: number }>();
  if (!results.length) return;
  const ingest = new Ingest(env.INGEST_URL, env.INGEST_TOKEN);
  let failed = 0;
  for (const { event_id: id, want } of results) {
    try {
      await ingest.pin(id, want === 1);
      await env.DB.prepare('UPDATE pins SET synced = ? WHERE event_id = ?').bind(want, id).run();
    } catch (err) {
      failed++;
      await env.DB.prepare('UPDATE pins SET tries = tries + 1 WHERE event_id = ?').bind(id).run();
      if (failed === 1) log('pin not confirmed', { err }, 'warn');
    }
  }
}
