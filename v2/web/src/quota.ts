// What answers may cost. Two limits: questions per asker per day, and Workers AI neurons per day.
// The account has 10,000 free neurons a day; the ingest server's triage uses up to 9,000 of them.
import type { Env } from './env';
import { Failure } from './http';
import type { Usage } from './types';
import { hmac, iso, nextUtcMidnight, utcDay } from './util';

export const ASKS_PER_DAY = { signedOut: 3, signedIn: 20 } as const;

/** The Worker's share of the day. Past it, model work waits until 00:00 UTC. */
export const NEURONS_PER_DAY = 850;
/** What each kind of work may take of that share at most, and what the others have to leave it. */
export const SHARES = {
  signedOut: { most: 300, kept: 0 },
  signedIn: { most: 600, kept: 300 },
  watch: { most: 250, kept: 120 },
  brief: { most: 130, kept: 130 },
} as const;
export type Payer = keyof typeof SHARES;
const KEPT = JSON.stringify(Object.fromEntries(Object.entries(SHARES).map(([payer, s]) => [payer, s.kept])));

export interface Asker {
  /** User id, or a keyed hash of the address. */
  who: string;
  signedIn: boolean;
}

export async function asker(env: Env, userId: string | null, ip: string, now: number): Promise<Asker> {
  if (userId) return { who: userId, signedIn: true };
  // An IPv6 caller controls a whole /64. Keyed and salted by day, so the table holds no addresses.
  const net = ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
  return { who: `ip:${(await hmac(env.INGEST_TOKEN, `${utcDay(now)} ${net}`)).slice(0, 32)}`, signedIn: false };
}

const limitOf = (a: Asker) => (a.signedIn ? ASKS_PER_DAY.signedIn : ASKS_PER_DAY.signedOut);
const usage = (a: Asker, used: number, now: number): Usage => ({ asks_used: used, asks_limit: limitOf(a), resets_at: iso(nextUtcMidnight(now)) });

export async function readUsage(db: D1Database, a: Asker, now: number): Promise<Usage> {
  const n = await db.prepare('SELECT n FROM asks WHERE day = ? AND who = ?').bind(utcDay(now), a.who).first<number>('n');
  return usage(a, n ?? 0, now);
}

/** Count one question, or fail when the day's are used up. */
export async function takeAsk(db: D1Database, a: Asker, now: number): Promise<Usage> {
  const n = await db
    .prepare('INSERT INTO asks (day, who, n) VALUES (?1, ?2, 1) ON CONFLICT DO UPDATE SET n = n + 1 WHERE n < ?3 RETURNING n')
    .bind(utcDay(now), a.who, limitOf(a))
    .first<number>('n');
  if (n === null) throw new Failure('quota', a.signedIn ? 'You have used today’s questions' : 'Sign in to ask more today');
  return usage(a, n, now);
}

/** Give a question back when it got no answer. */
export async function returnAsk(db: D1Database, a: Asker, now: number): Promise<void> {
  await db.prepare('UPDATE asks SET n = n - 1 WHERE day = ? AND who = ? AND n > 0').bind(utcDay(now), a.who).run();
}

/**
 * Set neurons aside before a model call. Call the result with what the call really used.
 * Fails with `ai_paused` once the day's share is gone: work waits, it is never done worse.
 */
export async function reserveNeurons(db: D1Database, payer: Payer, estimate: number, now: number): Promise<(used: number) => Promise<void>> {
  const day = utcDay(now);
  const taken = await db
    .prepare(
      `INSERT INTO ai_usage (day, payer, neurons) SELECT ?1, ?2, ?3
       WHERE ?3 + coalesce((SELECT neurons FROM ai_usage WHERE day = ?1 AND payer = ?2), 0) <= min(?5, ?4 - (
         SELECT sum(max(share.value, coalesce(used.neurons, 0))) FROM json_each(?6) AS share LEFT JOIN ai_usage AS used ON used.day = ?1 AND used.payer = share.key
         WHERE share.key <> ?2))
       ON CONFLICT DO UPDATE SET neurons = neurons + excluded.neurons RETURNING neurons`,
    )
    .bind(day, payer, estimate, NEURONS_PER_DAY, SHARES[payer].most, KEPT)
    .first<number>('neurons');
  if (taken === null) throw new Failure('ai_paused', 'Answers are paused until 00:00 UTC');
  return async (used) => {
    await db.prepare('UPDATE ai_usage SET neurons = max(0, neurons + ?) WHERE day = ? AND payer = ?').bind(used - estimate, day, payer).run();
  };
}
