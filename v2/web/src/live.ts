import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import type { DeskEvent, LiveMessage, MaprEvent, Merge } from './types';
import { iso } from './util';
import { isFresh, toDesk, WINDOW_MS } from './window';

export interface Change {
  upsert: MaprEvent[];
  /** Ids that must not be on the desk. */
  drop: number[];
  merges?: Merge[];
  /** Where the next sync carries on. Stored with the events, so neither can get ahead of the other. */
  cursor: string;
  now: number;
}

export interface Applied {
  /** Events that are new or different. */
  changed: number;
  removed: number;
}

export interface HubHealth {
  /** Last successful sync, whether or not it brought anything. */
  synced_at: number | null;
  events: number;
  seq: number;
  sockets: number;
}

type MetaKey = 'seq' | 'cursor' | 'written_at' | 'synced_at' | 'floor' | 'matched';

/** Live messages go out in chunks so one socket frame stays small. */
const CHUNK = 100;
/** Set by the Worker on the request it forwards: the signed-in user, and their session's id. */
export const USER_HEADER = 'x-mapr-user';
export const SESSION_HEADER = 'x-mapr-session';

/**
 * The desk's 24-hour window and everyone watching it.
 *
 * Every change gets a sequence number. A page loads the window at some `seq` and opens its
 * socket with it; the hub first sends what changed since, so nothing falls between the two.
 * Sockets use the hibernation API: an idle hub leaves memory and bills no duration.
 */
export class LiveHub extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /** The serialised window at `seq`, rebuilt when it changes. */
  private cached: { seq: number; at: number; body: string } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Keepalive answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id        INTEGER PRIMARY KEY,
        seq       INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        desk      TEXT NOT NULL,   -- DeskEvent
        full      TEXT NOT NULL    -- MaprEvent
      );
      CREATE INDEX IF NOT EXISTS events_seq ON events (seq);
      CREATE TABLE IF NOT EXISTS removed (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS merges (n INTEGER PRIMARY KEY, id INTEGER NOT NULL, into_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
    `);
  }

  /* ---------- news in ---------- */

  cursor(): string | null {
    return this.meta('cursor');
  }

  /** Store one page of news and send the difference to every socket. */
  apply(c: Change): Applied {
    const seq = this.seq() + 1;
    const upsert: DeskEvent[] = [];
    const remove: number[] = [];

    this.ctx.storage.transactionSync(() => {
      const take = (id: number) => {
        if (this.sql.exec('DELETE FROM events WHERE id = ?', id).rowsWritten === 0) return;
        this.sql.exec('INSERT OR REPLACE INTO removed (id, seq, at) VALUES (?, ?, ?)', id, seq, c.now);
        remove.push(id);
      };
      for (const e of c.upsert) {
        if (!isFresh(e, c.now)) {
          take(e.id);
          continue;
        }
        const full = JSON.stringify(e);
        const [had] = this.sql.exec<{ full: string }>('SELECT full FROM events WHERE id = ?', e.id);
        if (had?.full === full) continue;
        const desk = toDesk(e);
        this.sql.exec(
          'INSERT OR REPLACE INTO events (id, seq, last_seen, desk, full) VALUES (?, ?, ?, ?, ?)',
          e.id,
          seq,
          Date.parse(e.last_seen),
          JSON.stringify(desk),
          full,
        );
        this.sql.exec('DELETE FROM removed WHERE id = ?', e.id);
        upsert.push(desk);
      }
      for (const id of c.drop) take(id);
      for (const m of c.merges ?? []) this.sql.exec('INSERT INTO merges (id, into_id) VALUES (?, ?)', m.id, m.into);

      // Events age out without a message: every reader applies the same 24 hours.
      this.sql.exec('DELETE FROM events WHERE last_seen < ?', c.now - WINDOW_MS);
      const [gone] = this.sql.exec<{ seq: number | null }>('SELECT max(seq) AS seq FROM removed WHERE at < ?', c.now - WINDOW_MS);
      if (gone?.seq) {
        this.sql.exec('DELETE FROM removed WHERE seq <= ?', gone.seq);
        this.setMeta('floor', gone.seq);
      }
      this.setMeta('cursor', c.cursor);
      this.setMeta('synced_at', c.now);
      if (upsert.length || remove.length) {
        this.setMeta('seq', seq);
        this.setMeta('written_at', c.now);
      }
    });

    if (upsert.length || remove.length) for (const m of eventMessages(seq - 1, seq, upsert, remove)) this.send(this.ctx.getWebSockets(), m);
    return { changed: upsert.length, removed: remove.length };
  }

  /** News the accounts have not caught up with yet: changed events, as DeskEvent JSON, and merges, oldest first. */
  unmatched(): { seq: number; events: string[]; merges: Array<Merge & { n: number }> } {
    const events = this.sql.exec<{ desk: string }>('SELECT desk FROM events WHERE seq > ?', Number(this.meta('matched') ?? 0)).toArray();
    const merges = this.sql.exec<{ n: number; id: number; into: number }>('SELECT n, id, into_id AS "into" FROM merges ORDER BY n').toArray();
    return { seq: this.seq(), events: events.map((r) => r.desk), merges };
  }

  /** Called once all of it is stored, so a round that fails is done again. */
  matched(seq: number, merge = 0): void {
    this.setMeta('matched', seq);
    this.sql.exec('DELETE FROM merges WHERE n <= ?', merge);
  }

  /* ---------- news out ---------- */

  /** GET /api/events, already serialised: 1,000+ events are joined as text, never parsed. */
  window(now: number): { version: string; body: string } {
    const seq = this.seq();
    // Same news, but a minute on some of it may have aged out.
    if (this.cached?.seq !== seq || now - this.cached.at > 60_000) {
      const rows: string[] = [];
      for (const r of this.sql.exec<{ desk: string }>('SELECT desk FROM events WHERE last_seen >= ? ORDER BY last_seen DESC, id DESC', now - WINDOW_MS)) rows.push(r.desk);
      const written = this.meta('written_at');
      const head = `{"seq":${seq},"written_at":${written ? JSON.stringify(iso(Number(written))) : 'null'},"events":[`;
      this.cached = { seq, at: now, body: `${head}${rows.join(',')}]}` };
    }
    return { version: `${seq}.${this.cached.at}`, body: this.cached.body };
  }

  /** One event in full while it is in the window, else null. As JSON: RPC types cannot carry `facts`. */
  event(id: number): string | null {
    const [r] = this.sql.exec<{ full: string }>('SELECT full FROM events WHERE id = ?', id);
    return r?.full ?? null;
  }

  /** Changes whenever the event does, and when it leaves the desk. 0 for one the hub does not know. */
  version(id: number): number {
    const [r] = this.sql.exec<{ seq: number }>('SELECT seq FROM events WHERE id = ?1 UNION ALL SELECT seq FROM removed WHERE id = ?1', id);
    return r?.seq ?? 0;
  }

  /** The heaviest events of the window, in full, as JSON. */
  top(limit: number, now: number): string[] {
    return this.sql
      .exec<{ full: string }>(
        `SELECT full FROM events WHERE last_seen >= ?
         ORDER BY coalesce(json_extract(desk, '$.severity'), 0) DESC, json_extract(desk, '$.source_count') DESC, last_seen DESC LIMIT ?`,
        now - WINDOW_MS,
        limit,
      )
      .toArray()
      .map((r) => r.full);
  }

  health(): HubHealth {
    const synced = this.meta('synced_at');
    return {
      synced_at: synced ? Number(synced) : null,
      events: this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM events').one().n,
      seq: this.seq(),
      sockets: this.ctx.getWebSockets().length,
    };
  }

  /* ---------- sockets ---------- */

  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
    const user = req.headers.get(USER_HEADER);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, user ? [`user:${user}`, `session:${req.headers.get(SESSION_HEADER)}`] : []);
    const since = new URL(req.url).searchParams.get('seq');
    if (since !== null) this.catchUp(server, Number(since));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Send a message to one user's open desks. Returns how many got it. */
  toUser(userId: string, message: LiveMessage): number {
    return this.send(this.ctx.getWebSockets(`user:${userId}`), message);
  }

  /** Close the sockets of a session, or of all a user's sessions, so that signing out also ends the alerts there. */
  signedOut(who: { session: string } | { user: string }): void {
    const tag = 'session' in who ? `session:${who.session}` : `user:${who.user}`;
    for (const ws of this.ctx.getWebSockets(tag)) ws.close(4001, 'signed out');
  }

  private catchUp(ws: WebSocket, since: number): void {
    const seq = this.seq();
    if (since === seq) return;
    // Ahead of us (the hub was reset) or older than the removals we still hold.
    if (!Number.isInteger(since) || since > seq || since < Number(this.meta('floor') ?? 0)) {
      this.send([ws], { type: 'reload' });
      return;
    }
    const upsert = this.sql
      .exec<{ desk: string }>('SELECT desk FROM events WHERE seq > ?', since)
      .toArray()
      .map((r) => JSON.parse(r.desk) as DeskEvent);
    const remove = this.sql
      .exec<{ id: number }>('SELECT id FROM removed WHERE seq > ?', since)
      .toArray()
      .map((r) => r.id);
    for (const m of eventMessages(since, seq, upsert, remove)) this.send([ws], m);
  }

  private send(sockets: WebSocket[], message: LiveMessage): number {
    const text = JSON.stringify(message);
    let sent = 0;
    for (const ws of sockets) {
      try {
        ws.send(text);
        sent++;
      } catch {
        // Already closing; the runtime drops it.
      }
    }
    return sent;
  }

  /** Clients only listen. */
  override webSocketMessage(): void {}

  /** Hibernating sockets do not answer a close by themselves; without this the page sees 1006. */
  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
  }

  /* ---------- meta ---------- */

  private seq(): number {
    return Number(this.meta('seq') ?? 0);
  }

  private meta(k: MetaKey): string | null {
    const [r] = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k);
    return r?.v ?? null;
  }

  private setMeta(k: MetaKey, v: string | number): void {
    this.sql.exec('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', k, String(v));
  }
}

/** The change as socket messages. Only the last one carries the new seq, so a page cut off half way catches up on the rest. */
function eventMessages(from: number, seq: number, upsert: DeskEvent[], remove: number[]): LiveMessage[] {
  const out: LiveMessage[] = [];
  for (let i = 0; i === 0 || i < upsert.length; i += CHUNK) {
    const last = i + CHUNK >= upsert.length;
    out.push({ type: 'events', seq: last ? seq : from, upsert: upsert.slice(i, i + CHUNK), remove: i === 0 ? remove : [] });
  }
  return out;
}

/** One hub for everyone, near the ingest server and the database in western Europe. The hint counts only when it is first made. */
export const hub = (env: Env) => env.LIVE.getByName('desk', { locationHint: 'weur' });

/** The desk's own copy of a recent event. */
export async function recentEvent(env: Env, id: number): Promise<MaprEvent | null> {
  const text = await hub(env).event(id);
  return text === null ? null : (JSON.parse(text) as MaprEvent);
}
