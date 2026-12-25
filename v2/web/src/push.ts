// Alerts for desks that are closed, by Web Push: message encryption (RFC 8291), sender
// identity (RFC 8292), and one notification at most every five minutes per person.
import { Hono } from 'hono';
import { requireSession } from './auth';
import type { Env } from './env';
import { body, Failure, str, type AppEnv } from './http';
import type { DeskEvent, PushMessage } from './types';
import { fromBase64Url, HOUR, log, MINUTE, toBase64Url, utf8 } from './util';
import { byWeight } from './window';

const GAP = 5 * MINUTE;
const MAX_DEVICES = 10;
/** How long a push service holds a message for a device that is off. */
const TTL_SECONDS = 6 * 3600;
/** The browsers' push services. We post to nowhere else, whatever a client registers. */
const SERVICES = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$|^jmt17\.google\.com$/;

const EC = (name: 'ECDH' | 'ECDSA') => ({ name, namedCurve: 'P-256' });

function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* ---------- the message ---------- */

export interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

async function hkdf(key: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}

/** One aes128gcm record that only the subscribed browser can read. `fixed` is for the standard's test vector. */
export async function encrypt(sub: Subscription, text: string, fixed?: { keys: CryptoKeyPair; salt: Uint8Array<ArrayBuffer> }): Promise<Uint8Array<ArrayBuffer>> {
  const theirs = fromBase64Url(sub.p256dh);
  const keys = fixed?.keys ?? ((await crypto.subtle.generateKey(EC('ECDH'), true, ['deriveBits'])) as CryptoKeyPair);
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const ours = new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer);
  const theirKey = await crypto.subtle.importKey('raw', theirs, EC('ECDH'), false, []);
  // The installed types call the parameter `$public`; the runtime takes the standard name.
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirKey } as never, keys.privateKey, 256));
  const ikm = await hkdf(shared, fromBase64Url(sub.auth), join(utf8('WebPush: info\0'), theirs, ours), 32);
  const [key, nonce] = await Promise.all([hkdf(ikm, salt, utf8('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, utf8('Content-Encoding: nonce\0'), 12)]);
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  // 2 marks the last record.
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, join(utf8(text), new Uint8Array([2])));
  // Header: salt, record size 4096, then our public key.
  return join(salt, new Uint8Array([0, 0, 16, 0, ours.length]), ours, new Uint8Array(sealed));
}

/* ---------- the sender ---------- */

/** VAPID_KEY is a P-256 private key as a JWK; its public half is what browsers subscribe with. */
const readKey = (env: Env): JsonWebKey | null => (env.VAPID_KEY ? (JSON.parse(env.VAPID_KEY) as JsonWebKey) : null);
const publicKey = (k: JsonWebKey): string => toBase64Url(join(new Uint8Array([4]), fromBase64Url(k.x!), fromBase64Url(k.y!)));

export async function vapid(jwk: JsonWebKey, endpoint: string, now: number): Promise<string> {
  const part = (v: unknown) => toBase64Url(utf8(JSON.stringify(v)));
  const claims = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor((now + 12 * HOUR) / 1000), sub: 'https://mapr.stbrn.studio' })}`;
  const key = await crypto.subtle.importKey('jwk', jwk, EC('ECDSA'), false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(claims)));
  return `vapid t=${claims}.${toBase64Url(sig)}, k=${publicKey(jwk)}`;
}

/** False when the subscription is dead and should go. */
async function deliver(jwk: JsonWebKey, sub: Subscription, message: PushMessage, now: number): Promise<boolean> {
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { authorization: await vapid(jwk, sub.endpoint, now), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(TTL_SECONDS), urgency: 'high' },
    body: await encrypt(sub, JSON.stringify(message)),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  if (res.status === 404 || res.status === 410) return false;
  if (!res.ok) throw new Error(`push service said ${res.status}`);
  return true;
}

/* ---------- what to say ---------- */

interface Waiting {
  id: string;
  user_id: string;
  watch: string;
  event: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function compose(alerts: Array<{ watch: string; event: DeskEvent }>): PushMessage {
  if (alerts.length === 1) {
    const { watch, event } = alerts[0]!;
    return { title: clip(watch, 80), body: clip(event.title, 200), url: `/e/${event.id}`, tag: `event-${event.id}` };
  }
  const events = [...new Map(alerts.map((a) => [a.event.id, a.event])).values()].sort(byWeight);
  return { title: `${alerts.length} alerts`, body: events.slice(0, 3).map((e) => clip(e.title, 120)).join('\n'), url: '/alerts', tag: 'alerts' };
}

/** Send each person's new alerts to their devices, bundled into one notification. */
export async function pushAlerts(env: Env, now: number): Promise<number> {
  const jwk = readKey(env);
  if (!jwk) return 0;
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT a.id, a.user_id, w.name AS watch, a.event FROM alerts a JOIN watches w ON w.id = a.watch_id JOIN users u ON u.id = a.user_id
       WHERE a.pushed = 0 AND a.read_at IS NULL AND a.created_at > ?1 AND u.pushed_at <= ?2 AND EXISTS (SELECT 1 FROM push_subs p WHERE p.user_id = a.user_id)
       ORDER BY a.created_at LIMIT 500`,
    )
    // An alert older than an hour has stopped being news.
    .bind(now - HOUR, now - GAP)
    .all<Waiting>();
  let sent = 0;
  for (const [userId, waiting] of Map.groupBy(results, (r) => r.user_id)) {
    // Claimed before sending: a notification may be lost, but it never comes twice.
    await db.batch([
      db.prepare('UPDATE alerts SET pushed = 1 WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(waiting.map((w) => w.id))),
      db.prepare('UPDATE users SET pushed_at = ? WHERE id = ?').bind(now, userId),
    ]);
    const message = compose(waiting.map((w) => ({ watch: w.watch, event: JSON.parse(w.event) as DeskEvent })));
    const { results: subs } = await db.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE user_id = ?').bind(userId).all<Subscription>();
    await Promise.all(
      subs.map(async (sub) => {
        try {
          if (await deliver(jwk, sub, message, now)) sent++;
          else await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
        } catch (err) {
          log('push failed', { service: new URL(sub.endpoint).hostname, err }, 'warn');
        }
      }),
    );
  }
  return sent;
}

/* ---------- routes: /api/me/push ---------- */

const bytes = (v: unknown, what: string, length: number): string => {
  const s = str(v, what, 200).replace(/=+$/, '');
  try {
    if (fromBase64Url(s).length === length) return s;
  } catch {
    // Not base64url.
  }
  throw new Failure('invalid', `${what} is not valid`);
};

export const push = new Hono<AppEnv>()
  /** The key to subscribe with, or null while notifications are not set up. */
  .get('/', (c) => {
    const jwk = readKey(c.env);
    return c.json({ key: jwk && publicKey(jwk) });
  })

  /** Notify this browser. Takes PushSubscription.toJSON(). Ends with the session: signing out is enough. */
  .put('/', async (c) => {
    const { user, session } = await requireSession(c);
    const b = await body(c);
    const endpoint = str(b.endpoint, 'endpoint', 1000);
    const url = URL.parse(endpoint);
    if (url?.protocol !== 'https:' || url.port || url.username || !SERVICES.test(url.hostname)) throw new Failure('invalid', 'This browser’s push service is not known');
    const keys = (b.keys ?? {}) as Record<string, unknown>;
    const db = c.env.DB;
    await db.batch([
      db
        .prepare('INSERT OR REPLACE INTO push_subs (endpoint, user_id, session, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(endpoint, user.id, session, bytes(keys.p256dh, 'keys.p256dh', 65), bytes(keys.auth, 'keys.auth', 16), Date.now()),
      db.prepare('DELETE FROM push_subs WHERE user_id = ?1 AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE user_id = ?1 ORDER BY created_at DESC LIMIT ?2)').bind(user.id, MAX_DEVICES),
    ]);
    return c.json({ ok: true });
  })

  .delete('/', async (c) => {
    const { user } = await requireSession(c);
    const endpoint = str((await body(c)).endpoint, 'endpoint', 1000);
    await c.env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').bind(endpoint, user.id).run();
    return c.json({ ok: true });
  });
