import type { Context, MiddlewareHandler } from 'hono';
import type { Env } from './env';
import type { ApiError, ErrorCode } from './types';

export interface AppEnv {
  Bindings: Env;
}
export type Ctx = Context<AppEnv>;

const STATUS = {
  invalid: 400,
  signed_out: 401,
  forbidden: 403,
  not_found: 404,
  rate_limited: 429,
  quota: 429,
  ai_paused: 503,
  upstream: 502,
  internal: 500,
} as const satisfies Record<ErrorCode, number>;

/** An error the caller should see. Anything else thrown becomes a plain 500. */
export class Failure extends Error {
  override name = 'Failure';
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const failure = (c: Ctx, f: Failure) => c.json<ApiError>({ error: f.message, code: f.code }, STATUS[f.code]);

/** A write must come from our own page. Session cookies are SameSite=Lax as well. */
export const sameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  if (m !== 'GET' && m !== 'HEAD' && c.req.header('origin') !== new URL(c.req.url).origin) throw new Failure('forbidden', 'Cross-site request refused');
  await next();
};

export const clientIp = (c: Ctx): string => c.req.header('cf-connecting-ip') ?? 'local';

export async function limit(c: Ctx, limiter: 'RL_API' | 'RL_AUTH' | 'RL_ASK', key = clientIp(c)): Promise<void> {
  const { success } = await c.env[limiter].limit({ key });
  if (!success) throw new Failure('rate_limited', 'Too many requests. Try again in a minute.');
}

export const limited =
  (limiter: 'RL_API' | 'RL_AUTH'): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    await limit(c, limiter);
    await next();
  };

/**
 * Serve a public GET from this data centre's cache, or make it and keep it for `ttl` seconds.
 * `key` holds only the parameters the answer depends on, so junk in the URL cannot miss the cache.
 */
export async function cached(c: Ctx, key: string, ttl: number, make: () => Promise<unknown>): Promise<Response> {
  const at = new Request(new URL(`/api/${key}`, c.req.url));
  const hit = await caches.default.match(at);
  if (hit) return new Response(hit.body, hit);
  const res = c.json(await make());
  res.headers.set('cache-control', `public, max-age=${ttl}`);
  c.executionCtx.waitUntil(caches.default.put(at, res.clone()));
  return res;
}

/* ---------- reading input ---------- */

const MAX_BODY = 64 * 1024;

export async function body(c: Ctx): Promise<Record<string, unknown>> {
  let text = '';
  const read = new TextDecoder();
  for await (const part of c.req.raw.body ?? []) {
    text += read.decode(part as Uint8Array, { stream: true });
    if (text.length > MAX_BODY) throw new Failure('invalid', 'The request is too large');
  }
  let v: unknown = null;
  try {
    v = JSON.parse(text);
  } catch {
    // Falls through to the check below.
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Failure('invalid', 'Expected a JSON object');
  return v as Record<string, unknown>;
}

export function str(v: unknown, what: string, max: number, min = 1): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min) throw new Failure('invalid', `${what} is missing`);
  if (s.length > max) throw new Failure('invalid', `${what} is longer than ${max} characters`);
  return s;
}

export const optStr = (v: unknown, what: string, max: number): string => (v === undefined || v === null ? '' : str(v, what, max, 0));

export function int(v: unknown, what: string, min: number, max: number, def: number): number {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Failure('invalid', `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

const CATEGORIES = new Set(['conflict', 'unrest', 'political', 'seismic', 'weather', 'health', 'cyber', 'maritime', 'economic', 'other']);

function list(v: unknown, what: string, max: number, ok: (s: string) => boolean): string[] {
  const xs = v === undefined || v === null || v === '' ? [] : typeof v === 'string' ? v.split(',') : v;
  if (!Array.isArray(xs) || xs.length > max || !xs.every((x): x is string => typeof x === 'string' && ok(x))) throw new Failure('invalid', `${what} is not valid`);
  return [...new Set(xs)].sort();
}

/** ISO alpha-2 codes, from a JSON array or a comma-separated parameter. A region can name some 60 countries. */
export const countryList = (v: unknown) => list(v, 'countries', 120, (s) => /^[A-Z]{2}$/.test(s));
export const categoryList = (v: unknown) => list(v, 'categories', 10, (s) => CATEGORIES.has(s));

export function eventId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw new Failure('not_found', 'No such event');
  return id;
}
