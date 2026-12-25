// What belongs to a signed-in user: the account itself, watches, alerts, saved events and reports.
import { Hono } from 'hono';
import { findAnswer } from './ask';
import { clearSession, currentUser, passkeys, replaceRecoveryCode, requireUser, slideSession } from './auth';
import { findEvent } from './events';
import { body, categoryList, clientIp, countryList, eventId, Failure, int, optStr, str, type AppEnv, type Ctx } from './http';
import { hub } from './live';
import { markPin, syncPins } from './pins';
import { push } from './push';
import { asker, readUsage } from './quota';
import type { Alert, Cited, DeskEvent, MeResponse, Passkey, Report, ReportSummary, SavedEvent, WatchInput } from './types';
import { iso, isoOrNull } from './util';
import { toWatch, type WatchRow } from './watches';
import { toDesk } from './window';

const MAX_WATCHES = 20;
const MAX_SAVED = 500;
const MAX_REPORTS = 200;

/* ---------- /api/me ---------- */

const listPasskeys = async (db: D1Database, userId: string): Promise<Passkey[]> =>
  (await db.prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at').bind(userId).all<{ id: string; name: string; created_at: number; last_used_at: number | null }>()).results.map((r) => ({
    ...r,
    created_at: iso(r.created_at),
    last_used_at: isoOrNull(r.last_used_at),
  }));

const unread = async (db: D1Database, userId: string): Promise<number> =>
  (await db.prepare('SELECT count(*) AS n FROM alerts WHERE user_id = ? AND read_at IS NULL').bind(userId).first<number>('n')) ?? 0;

export const me = new Hono<AppEnv>()
  .get('/', async (c) => {
    const db = c.env.DB;
    const now = Date.now();
    const user = await currentUser(c);
    const usage = await readUsage(db, await asker(c.env, user?.id ?? null, clientIp(c), now), now);
    if (!user) return c.json<MeResponse>({ user, unread_alerts: 0, usage });
    const [keys, unread_alerts] = await Promise.all([listPasskeys(db, user.id), unread(db, user.id), slideSession(c)]);
    return c.json<MeResponse>({ user, passkeys: keys, unread_alerts, usage });
  })

  .patch('/', async (c) => {
    const user = await requireUser(c);
    const name = str((await body(c)).name, 'name', 60);
    await c.env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, user.id).run();
    return c.json({ user: { ...user, name } });
  })

  /** Delete the account and everything in it, at once and for good. */
  .delete('/', async (c) => {
    const user = await requireUser(c);
    const db = c.env.DB;
    const { results } = await db.prepare('SELECT event_id FROM saved WHERE user_id = ?').bind(user.id).all<{ event_id: number }>();
    // Foreign keys cascade to every table that names the user.
    await db.batch([db.prepare('DELETE FROM users WHERE id = ?').bind(user.id), db.prepare('DELETE FROM asks WHERE who = ?').bind(user.id), ...results.map((r) => markPin(db, r.event_id))]);
    c.executionCtx.waitUntil(syncPins(c.env));
    await hub(c.env).signedOut({ user: user.id });
    clearSession(c);
    return c.json({ ok: true });
  })

  .post('/recovery-code', async (c) => c.json({ recovery_code: await replaceRecoveryCode(c.env.DB, (await requireUser(c)).id) }))

  .get('/export', async (c) => {
    const user = await requireUser(c);
    const db = c.env.DB;
    const [keys, watches, alerts, saved, reports] = await Promise.all([listPasskeys(db, user.id), listWatches(c, user.id), listAlerts(c, user.id, false, 10_000), listSaved(c, user.id), fullReports(c, user.id)]);
    return c.json({ exported_at: iso(Date.now()), user, passkeys: keys, watches, alerts, saved, reports }, 200, { 'content-disposition': 'attachment; filename="mapr-account.json"' });
  })

  .route('/passkeys', passkeys)
  .route('/push', push);

/* ---------- /api/watches ---------- */

const listWatches = async (c: Ctx, userId: string) => (await c.env.DB.prepare('SELECT * FROM watches WHERE user_id = ? ORDER BY created_at DESC').bind(userId).all<WatchRow>()).results.map(toWatch);

function readWatch(b: Record<string, unknown>, had?: WatchInput): WatchInput {
  const pick = <K extends keyof WatchInput>(k: K) => (b[k] === undefined && had ? had[k] : b[k]);
  const query = str(pick('query'), 'query', 200);
  const w: WatchInput = {
    query,
    name: str(pick('name') ?? query, 'name', 80),
    text: optStr(pick('text'), 'text', 200),
    countries: countryList(pick('countries')),
    categories: categoryList(pick('categories')),
    min_severity: int(pick('min_severity'), 'min_severity', 0, 4, 0),
    notify: pick('notify') !== false,
  };
  if (!w.text && !w.countries.length && !w.categories.length && !w.min_severity) throw new Failure('invalid', 'A watch needs a place, a category, a severity or some words');
  return w;
}

export const watches = new Hono<AppEnv>()
  .get('/', async (c) => c.json({ watches: await listWatches(c, (await requireUser(c)).id) }))

  .post('/', async (c) => {
    const user = await requireUser(c);
    const w = readWatch(await body(c));
    const now = Date.now();
    const row = await c.env.DB.prepare(
      `INSERT INTO watches (id, user_id, name, query, text, countries, categories, min_severity, notify, created_at, checked_to)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10 WHERE (SELECT count(*) FROM watches WHERE user_id = ?2) < ?11 RETURNING *`,
    )
      .bind(crypto.randomUUID(), user.id, w.name, w.query, w.text, JSON.stringify(w.countries), JSON.stringify(w.categories), w.min_severity, Number(w.notify), now, MAX_WATCHES)
      .first<WatchRow>();
    if (!row) throw new Failure('quota', `An account can hold ${MAX_WATCHES} watches`);
    return c.json({ watch: toWatch(row) }, 201);
  })

  .patch('/:id', async (c) => {
    const user = await requireUser(c);
    const id = c.req.param('id');
    const db = c.env.DB;
    const had = await db.prepare('SELECT * FROM watches WHERE id = ? AND user_id = ?').bind(id, user.id).first<WatchRow>();
    if (!had) throw new Failure('not_found', 'No such watch');
    const w = readWatch(await body(c), toWatch(had));
    // Switched back on, it starts from now: no alerts for the time it was off.
    const checkedTo = w.notify && !had.notify ? Date.now() : had.checked_to;
    const row = await db
      .prepare('UPDATE watches SET name = ?, query = ?, text = ?, countries = ?, categories = ?, min_severity = ?, notify = ?, checked_to = ? WHERE id = ? AND user_id = ? RETURNING *')
      .bind(w.name, w.query, w.text, JSON.stringify(w.countries), JSON.stringify(w.categories), w.min_severity, Number(w.notify), checkedTo, id, user.id)
      .first<WatchRow>();
    if (!row) throw new Failure('not_found', 'No such watch');
    // New words, new verdicts.
    if (w.text !== had.text) await db.prepare('DELETE FROM watch_checks WHERE watch_id = ?').bind(id).run();
    return c.json({ watch: toWatch(row) });
  })

  .delete('/:id', async (c) => {
    const user = await requireUser(c);
    const { meta } = await c.env.DB.prepare('DELETE FROM watches WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run();
    if (!meta.changes) throw new Failure('not_found', 'No such watch');
    return c.json({ ok: true });
  });

/* ---------- /api/alerts ---------- */

async function listAlerts(c: Ctx, userId: string, unreadOnly: boolean, max: number): Promise<Alert[]> {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.watch_id, w.name AS watch_name, a.event, a.created_at, a.read_at FROM alerts a JOIN watches w ON w.id = a.watch_id
     WHERE a.user_id = ? ${unreadOnly ? 'AND a.read_at IS NULL' : ''} ORDER BY a.created_at DESC LIMIT ?`,
  )
    .bind(userId, max)
    .all<Omit<Alert, 'event' | 'created_at' | 'read_at'> & { event: string; created_at: number; read_at: number | null }>();
  return results.map((r) => ({ ...r, event: JSON.parse(r.event) as DeskEvent, created_at: iso(r.created_at), read_at: isoOrNull(r.read_at) }));
}

export const alerts = new Hono<AppEnv>()
  .get('/', async (c) => {
    const user = await requireUser(c);
    const [list, n] = await Promise.all([listAlerts(c, user.id, c.req.query('unread') === '1', 200), unread(c.env.DB, user.id)]);
    return c.json({ alerts: list, unread: n });
  })
  .post('/read', async (c) => {
    const user = await requireUser(c);
    const b = await body(c);
    const db = c.env.DB;
    const now = Date.now();
    if (b.all === true) await db.prepare('UPDATE alerts SET read_at = ? WHERE user_id = ? AND read_at IS NULL').bind(now, user.id).run();
    else {
      const ids = b.ids;
      if (!Array.isArray(ids) || ids.length > 200 || !ids.every((x) => typeof x === 'string')) throw new Failure('invalid', 'ids is not valid');
      await db.prepare('UPDATE alerts SET read_at = ?1 WHERE user_id = ?2 AND read_at IS NULL AND id IN (SELECT value FROM json_each(?3))').bind(now, user.id, JSON.stringify(ids)).run();
    }
    return c.json({ unread: await unread(db, user.id) });
  });

/* ---------- /api/saved ---------- */

async function listSaved(c: Ctx, userId: string): Promise<SavedEvent[]> {
  const { results } = await c.env.DB.prepare('SELECT event, note, created_at FROM saved WHERE user_id = ? ORDER BY created_at DESC').bind(userId).all<{ event: string; note: string; created_at: number }>();
  return results.map((r) => ({ event: JSON.parse(r.event) as DeskEvent, note: r.note, created_at: iso(r.created_at) }));
}

export const saved = new Hono<AppEnv>()
  .get('/', async (c) => c.json({ saved: await listSaved(c, (await requireUser(c)).id) }))

  /** Save an event, or change the note on one already saved. Without a note, the one there stays. */
  .put('/:id', async (c) => {
    const user = await requireUser(c);
    const id = eventId(c.req.param('id'));
    const sent = (await body(c)).note;
    const note = sent === undefined ? null : optStr(sent, 'note', 2000);
    const db = c.env.DB;
    const again = await db.prepare('UPDATE saved SET note = coalesce(?, note) WHERE user_id = ? AND event_id = ?').bind(note, user.id, id).run();
    if (again.meta.changes) return c.json({ ok: true });
    const event = toDesk(await findEvent(c.env, id));
    // A merged event comes back as the one it became, which may be saved already.
    const { meta } = await db
      .prepare(
        `INSERT INTO saved (user_id, event_id, event, note, created_at) SELECT ?1, ?2, ?3, coalesce(?4, ''), ?5 WHERE (SELECT count(*) FROM saved WHERE user_id = ?1) < ?6
         ON CONFLICT DO UPDATE SET note = coalesce(?4, note)`,
      )
      .bind(user.id, event.id, JSON.stringify(event), note, Date.now(), MAX_SAVED)
      .run();
    if (!meta.changes) throw new Failure('quota', `An account can hold ${MAX_SAVED} saved events`);
    await markPin(db, event.id).run();
    c.executionCtx.waitUntil(syncPins(c.env));
    return c.json({ ok: true }, 201);
  })

  .delete('/:id', async (c) => {
    const user = await requireUser(c);
    const id = eventId(c.req.param('id'));
    const db = c.env.DB;
    const remove = async (eventId: number) => (await db.batch([db.prepare('DELETE FROM saved WHERE user_id = ? AND event_id = ?').bind(user.id, eventId), markPin(db, eventId)]))[0]!.meta.changes > 0;
    if (!(await remove(id))) {
      // The page may still know the event by the id it had before a merge.
      const event = await findEvent(c.env, id).catch(() => null);
      if (event && event.id !== id) await remove(event.id);
    }
    c.executionCtx.waitUntil(syncPins(c.env));
    return c.json({ ok: true });
  });

/* ---------- /api/reports ---------- */

interface ReportRow {
  id: string;
  title: string;
  question: string;
  text: string;
  events: string;
  created_at: number;
}

const toReport = (r: ReportRow): Report => ({ id: r.id, title: r.title, question: r.question, text: r.text, events: JSON.parse(r.events) as Cited[], created_at: iso(r.created_at) });

const fullReports = async (c: Ctx, userId: string) =>
  (await c.env.DB.prepare('SELECT id, title, question, text, events, created_at FROM reports WHERE user_id = ? ORDER BY created_at DESC').bind(userId).all<ReportRow>()).results.map(toReport);

async function oneReport(c: Ctx): Promise<Report> {
  const user = await requireUser(c);
  const row = await c.env.DB.prepare('SELECT id, title, question, text, events, created_at FROM reports WHERE id = ? AND user_id = ?').bind(c.req.param('id') ?? '', user.id).first<ReportRow>();
  if (!row) throw new Failure('not_found', 'No such report');
  return toReport(row);
}

/** Text from feeds and the model goes into Markdown as text, not as markup. */
const plain = (s: string) => s.replace(/[\\`*_[\]<>#|]/g, '\\$&');
const md = (s: string) => plain(s).replace(/\s+/g, ' ');
const link = (url: string): string => {
  const u = URL.parse(url);
  return u && /^https?:$/.test(u.protocol) ? u.href.replace(/\(/g, '%28').replace(/\)/g, '%29') : '';
};

/** Citations become numbered footnotes, with every source linked. */
export function reportMarkdown(r: Report): string {
  const n = new Map(r.events.map((e, i) => [e.id, i + 1]));
  const text = plain(r.text).replace(/\\\[(\d+)\\\]/g, (_, id: string) => (n.has(Number(id)) ? `[^${n.get(Number(id))}]` : ''));
  const notes = r.events.map((e, i) => {
    const sources = e.sources.map((s) => `[${md(s.source)}](${link(s.url)})${s.published_at ? `, ${s.published_at.slice(0, 16).replace('T', ' ')} UTC` : ''}`).join('; ');
    return `[^${i + 1}]: ${md(e.title)}. ${sources}`;
  });
  return `# ${md(r.title)}\n\n${r.created_at.slice(0, 16).replace('T', ' ')} UTC · mapr.stbrn.studio\n\n**${md(r.question)}**\n\n${text}\n\n${notes.join('\n')}\n`;
}

export const reports = new Hono<AppEnv>()
  .get('/', async (c) => {
    const user = await requireUser(c);
    const { results } = await c.env.DB.prepare('SELECT id, title, question, created_at FROM reports WHERE user_id = ? ORDER BY created_at DESC').bind(user.id).all<Omit<ReportSummary, 'created_at'> & { created_at: number }>();
    return c.json({ reports: results.map((r): ReportSummary => ({ ...r, created_at: iso(r.created_at) })) });
  })

  .post('/', async (c) => {
    const user = await requireUser(c);
    const b = await body(c);
    const answer = await findAnswer(c.env.DB, str(b.answer_id, 'answer_id', 40));
    if (!answer) throw new Failure('not_found', 'That answer has expired. Ask again.');
    const title = optStr(b.title, 'title', 120) || answer.question.slice(0, 120);
    const row = await c.env.DB.prepare(
      `INSERT INTO reports (id, user_id, title, question, text, events, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE (SELECT count(*) FROM reports WHERE user_id = ?2) < ?8 RETURNING id, title, question, text, events, created_at`,
    )
      .bind(crypto.randomUUID(), user.id, title, answer.question, answer.text, answer.events, Date.now(), MAX_REPORTS)
      .first<ReportRow>();
    if (!row) throw new Failure('quota', `An account can hold ${MAX_REPORTS} reports`);
    return c.json({ report: toReport(row) }, 201);
  })

  .get('/:id', async (c) => c.json({ report: await oneReport(c) }))

  .get('/:id/export', async (c) => {
    const r = await oneReport(c);
    return c.body(reportMarkdown(r), 200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="mapr-report-${r.created_at.slice(0, 10)}.md"` });
  })

  .delete('/:id', async (c) => {
    const user = await requireUser(c);
    const { meta } = await c.env.DB.prepare('DELETE FROM reports WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run();
    if (!meta.changes) throw new Failure('not_found', 'No such report');
    return c.json({ ok: true });
  });
