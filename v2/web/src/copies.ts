// Alerts and saved events hold their own copy of an event, so that they still read after it expires.
// This keeps the copies in step with the news.
import type { Merge } from './types';

/** The English headline and the summary arrive minutes after the news. `events` are DeskEvents as JSON. */
export async function refreshCopies(db: D1Database, events: string[]): Promise<void> {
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

/** Two events turned out to be one story: whoever holds the one that went now holds the one that stayed. */
export async function moveCopies(db: D1Database, merges: Merge[]): Promise<void> {
  if (!merges.length) return;
  // Oldest first, so an event that went on to be merged itself passes its followers along.
  const into = new Map<number, number>();
  for (const m of merges) {
    for (const [from, to] of into) if (to === m.id) into.set(from, m.into);
    into.set(m.id, m.into);
  }
  const { results: held } = await db
    .prepare(
      `SELECT value AS id FROM json_each(?) AS gone
       WHERE EXISTS (SELECT 1 FROM alerts WHERE event_id = gone.value) OR EXISTS (SELECT 1 FROM saved WHERE event_id = gone.value) OR EXISTS (SELECT 1 FROM pins WHERE event_id = gone.value)`,
    )
    .bind(JSON.stringify([...into.keys()]))
    .all<{ id: number }>();

  for (const { id } of held) {
    const run = (sql: string) => db.prepare(sql).bind(id, into.get(id)!);
    await db.batch([
      // Saved both: one stays, with both notes.
      run(`UPDATE saved SET note = trim(saved.note || char(10) || gone.note, char(10)) FROM saved AS gone
           WHERE gone.event_id = ?1 AND saved.event_id = ?2 AND saved.user_id = gone.user_id AND saved.note <> gone.note`),
      ...['alerts', 'saved'].flatMap((table) => [
        run(`UPDATE OR IGNORE ${table} SET event_id = ?2, event = json_set(event, '$.id', ?2) WHERE event_id = ?1`),
        db.prepare(`DELETE FROM ${table} WHERE event_id = ?`).bind(id),
      ]),
      // The ingest server pins by story, so a pin taken off the old id would come off the new one.
      // Settle it afresh from who has the story saved now, whatever was confirmed before.
      run(`INSERT INTO pins (event_id, want, synced) SELECT ?2, now.want, 1 - now.want FROM (SELECT EXISTS (SELECT 1 FROM saved WHERE event_id = ?2) AS want) AS now
           WHERE EXISTS (SELECT 1 FROM pins WHERE event_id = ?1)
           ON CONFLICT DO UPDATE SET want = excluded.want, synced = excluded.synced, tries = 0, next_try = 0`),
      db.prepare('DELETE FROM pins WHERE event_id = ?').bind(id),
    ]);
  }
}
