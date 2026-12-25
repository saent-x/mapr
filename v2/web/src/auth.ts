// Accounts with passkeys: no password, no email, no third party. WebAuthn itself is checked by
// @simplewebauthn/server; this file holds the ceremonies, the sessions and the recovery code.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { body, Failure, limited, str, type AppEnv, type Ctx } from './http';
import { hub } from './live';
import type { User } from './types';
import { DAY, iso, MINUTE, randomToken, sha256 } from './util';

const SESSION = 'mapr';
const CEREMONY = 'mapr-passkey';
const SESSION_TTL = 60 * DAY;
const CEREMONY_TTL = 5 * MINUTE;
const MAX_PASSKEYS = 10;

/* ---------- sessions ---------- */

interface UserRow {
  id: string;
  name: string;
  created_at: number;
}

const toUser = (r: UserRow): User => ({ id: r.id, name: r.name, created_at: iso(r.created_at) });

const putCookie = (c: Ctx, name: string, value: string, ttl: number) =>
  // __Host-: only this host set it, over HTTPS, for every path.
  setCookie(c, name, value, { prefix: 'host', secure: true, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: Math.floor(ttl / 1000) });

/** Statement that opens a session, and the cookie value for it. */
async function newSession(db: D1Database, userId: string, now: number): Promise<{ token: string; insert: D1PreparedStatement }> {
  const token = randomToken();
  return {
    token,
    insert: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256(token), userId, now, now + SESSION_TTL),
  };
}

/** Who is signed in, and the id of their session: the hash of its token. */
export async function readSession(c: Ctx): Promise<{ user: User; session: string } | null> {
  const token = getCookie(c, SESSION, 'host');
  if (!token) return null;
  const session = await sha256(token);
  const row = await c.env.DB.prepare('SELECT u.id, u.name, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?').bind(session, Date.now()).first<UserRow>();
  return row && { user: toUser(row), session };
}

export const currentUser = async (c: Ctx): Promise<User | null> => (await readSession(c))?.user ?? null;

/** Start the session's 60 days again, at most once a day. Every page load asks for /api/me, so a desk in use stays signed in. */
export async function slideSession(c: Ctx): Promise<void> {
  const token = getCookie(c, SESSION, 'host');
  if (!token) return;
  const until = Date.now() + SESSION_TTL;
  const { meta } = await c.env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ? AND expires_at < ?').bind(until, await sha256(token), until - DAY).run();
  if (meta.changes) putCookie(c, SESSION, token, SESSION_TTL);
}

export async function requireSession(c: Ctx): Promise<{ user: User; session: string }> {
  const s = await readSession(c);
  if (!s) throw new Failure('signed_out', 'Sign in first');
  return s;
}

export const requireUser = async (c: Ctx): Promise<User> => (await requireSession(c)).user;

export const clearSession = (c: Ctx) => deleteCookie(c, SESSION, { prefix: 'host', secure: true, path: '/' });

/* ---------- ceremonies ---------- */

type Kind = 'register' | 'login';
interface Ceremony {
  challenge: string;
  user_id: string | null;
  name: string | null;
}

async function begin(c: Ctx, kind: Kind, challenge: string, userId: string | null, name: string | null): Promise<void> {
  const id = randomToken();
  await c.env.DB.prepare('INSERT INTO ceremonies (id, kind, challenge, user_id, name, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, kind, challenge, userId, name, Date.now() + CEREMONY_TTL)
    .run();
  putCookie(c, CEREMONY, id, CEREMONY_TTL);
}

/** Read the ceremony back and burn it: a challenge works once. */
async function finish(c: Ctx, kind: Kind): Promise<Ceremony> {
  const id = getCookie(c, CEREMONY, 'host');
  deleteCookie(c, CEREMONY, { prefix: 'host', secure: true, path: '/' });
  const row = id
    ? await c.env.DB.prepare('DELETE FROM ceremonies WHERE id = ? AND kind = ? AND expires_at > ? RETURNING challenge, user_id, name').bind(id, kind, Date.now()).first<Ceremony>()
    : null;
  if (!row) throw new Failure('invalid', 'That took too long. Try again.');
  return row;
}

const site = (c: Ctx) => {
  const { origin, hostname } = new URL(c.req.url);
  return { origin, rpID: hostname };
};

/** What to call a passkey in the account's list. */
export function deviceName(ua: string): string {
  const [, name] = ([['iPhone', 'iPhone'], ['iPad', 'iPad'], ['Android', 'Android'], ['Mac OS X', 'Mac'], ['Windows', 'Windows'], ['CrOS', 'Chromebook'], ['Linux', 'Linux']] as const).find(([k]) => ua.includes(k)) ?? ['', 'Passkey'];
  return name;
}

/* ---------- recovery code ---------- */

const CODE_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32: no I, L, O, U

/** 125 random bits as five groups of five. */
export function newRecoveryCode(): string {
  const chars = Array.from(crypto.getRandomValues(new Uint8Array(25)), (b) => CODE_CHARS[b & 31]).join('');
  return chars.match(/.{5}/g)!.join('-');
}

/** Forgive case, spacing and the look-alikes the alphabet leaves out. */
export const readRecoveryCode = (s: string): string => s.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
const hashCode = (code: string) => sha256(readRecoveryCode(code));

/** Give the account a new code. The one before stops working. */
export async function replaceRecoveryCode(db: D1Database, userId: string): Promise<string> {
  const code = newRecoveryCode();
  await db.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?').bind(await hashCode(code), userId).run();
  return code;
}

/* ---------- routes: /api/auth ---------- */

export const auth = new Hono<AppEnv>()
  .use(limited('RL_AUTH'))

  /** Start a new account, or add a passkey to the one signed in. */
  .post('/register/options', async (c) => {
    const user = await currentUser(c);
    const name = user ? user.name : str((await body(c)).name, 'name', 60);
    const userId = user?.id ?? crypto.randomUUID();
    const have = user ? (await c.env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').bind(user.id).all<{ id: string; transports: string }>()).results : [];
    if (have.length >= MAX_PASSKEYS) throw new Failure('invalid', `An account can hold ${MAX_PASSKEYS} passkeys`);
    const options = await generateRegistrationOptions({
      rpName: 'mapr',
      rpID: site(c).rpID,
      userID: new Uint8Array(new TextEncoder().encode(userId)),
      userName: name,
      userDisplayName: name,
      attestationType: 'none',
      excludeCredentials: have.map((p) => ({ id: p.id, transports: JSON.parse(p.transports) })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    await begin(c, 'register', options.challenge, userId, user ? null : name);
    return c.json(options);
  })

  .post('/register/verify', async (c) => {
    const { credential } = await body(c);
    const cer = await finish(c, 'register');
    const user = await currentUser(c);
    // An added passkey must land on the account that asked for it, still signed in.
    if (cer.name === null && user?.id !== cer.user_id) throw new Failure('signed_out', 'Sign in first');
    const { origin, rpID } = site(c);
    const v = await verifyRegistrationResponse({ response: credential as never, expectedChallenge: cer.challenge, expectedOrigin: origin, expectedRPID: rpID }).catch(() => null);
    if (!v?.verified) throw new Failure('invalid', 'That passkey could not be checked');

    const db = c.env.DB;
    const now = Date.now();
    const userId = cer.user_id!;
    const key = v.registrationInfo.credential;
    const addKey = db
      .prepare('INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(key.id, userId, key.publicKey, key.counter, JSON.stringify(key.transports ?? []), deviceName(c.req.header('user-agent') ?? ''), now, now);
    if (cer.name === null) {
      await addKey.run();
      return c.json({ user });
    }
    const code = newRecoveryCode();
    const session = await newSession(db, userId, now);
    await db.batch([
      db.prepare('INSERT INTO users (id, name, recovery_hash, created_at) VALUES (?, ?, ?, ?)').bind(userId, cer.name, await hashCode(code), now),
      addKey,
      session.insert,
    ]);
    putCookie(c, SESSION, session.token, SESSION_TTL);
    return c.json({ user: toUser({ id: userId, name: cer.name, created_at: now }), recovery_code: code });
  })

  .post('/login/options', async (c) => {
    const options = await generateAuthenticationOptions({ rpID: site(c).rpID, userVerification: 'required' });
    await begin(c, 'login', options.challenge, null, null);
    return c.json(options);
  })

  .post('/login/verify', async (c) => {
    const { credential } = await body(c);
    const cer = await finish(c, 'login');
    const db = c.env.DB;
    const row = await db
      .prepare('SELECT p.id AS key_id, p.public_key, p.counter, p.transports, u.id, u.name, u.created_at FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ?')
      .bind(String((credential as { id?: unknown } | undefined)?.id ?? ''))
      .first<UserRow & { key_id: string; public_key: ArrayBuffer; counter: number; transports: string }>();
    // The device may still offer a passkey whose account was deleted.
    if (!row) throw new Failure('not_found', 'No account uses this passkey');
    const { origin, rpID } = site(c);
    const v = await verifyAuthenticationResponse({
      response: credential as never,
      expectedChallenge: cer.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: { id: row.key_id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) },
    }).catch(() => null);
    if (!v?.verified) throw new Failure('invalid', 'That passkey could not be checked');
    const now = Date.now();
    const session = await newSession(db, row.id, now);
    await db.batch([db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').bind(v.authenticationInfo.newCounter, now, row.key_id), session.insert]);
    putCookie(c, SESSION, session.token, SESSION_TTL);
    return c.json({ user: toUser(row) });
  })

  /** Every passkey lost: the code signs in once, ends all other sessions and is replaced. */
  .post('/recover', async (c) => {
    const given = str((await body(c)).code, 'code', 100);
    const db = c.env.DB;
    const code = newRecoveryCode();
    const row = await db
      .prepare('UPDATE users SET recovery_hash = ? WHERE recovery_hash = ? RETURNING id, name, created_at')
      .bind(await hashCode(code), await hashCode(given))
      .first<UserRow>();
    if (!row) throw new Failure('invalid', 'That code does not match an account');
    const session = await newSession(db, row.id, Date.now());
    await db.batch([db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.id), session.insert]);
    await hub(c.env).signedOut({ user: row.id });
    putCookie(c, SESSION, session.token, SESSION_TTL);
    return c.json({ user: toUser(row), recovery_code: code });
  })

  /** Sign out here, or with `?all=1` on every device. */
  .post('/logout', async (c) => {
    const token = getCookie(c, SESSION, 'host');
    clearSession(c);
    if (token) {
      const session = await sha256(token);
      const row = await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ? RETURNING user_id').bind(session).first<{ user_id: string }>();
      if (row && c.req.query('all') === '1') {
        await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.user_id).run();
        await hub(c.env).signedOut({ user: row.user_id });
      } else if (row) await hub(c.env).signedOut({ session });
    }
    return c.json({ ok: true });
  });

/* ---------- routes: /api/me/passkeys, part of the account ---------- */

export const passkeys = new Hono<AppEnv>()
  .patch('/:id', async (c) => {
    const user = await requireUser(c);
    const name = str((await body(c)).name, 'name', 60);
    const { meta } = await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(name, c.req.param('id'), user.id).run();
    if (!meta.changes) throw new Failure('not_found', 'No such passkey');
    return c.json({ ok: true });
  })
  .delete('/:id', async (c) => {
    const user = await requireUser(c);
    const { meta } = await c.env.DB.prepare('DELETE FROM passkeys WHERE id = ?1 AND user_id = ?2 AND (SELECT count(*) FROM passkeys WHERE user_id = ?2) > 1')
      .bind(c.req.param('id'), user.id)
      .run();
    if (!meta.changes) throw new Failure('invalid', 'An account needs at least one passkey. Add another first.');
    return c.json({ ok: true });
  });
