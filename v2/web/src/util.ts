export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const iso = (ms: number): string => new Date(ms).toISOString();
export const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));
export const utcDay = (ms: number): string => iso(ms).slice(0, 10);
export const nextUtcMidnight = (ms: number): number => (Math.floor(ms / DAY) + 1) * DAY;

const enc = new TextEncoder();
export const utf8 = (s: string): Uint8Array<ArrayBuffer> => enc.encode(s) as Uint8Array<ArrayBuffer>;

export const toBase64Url = (bytes: Uint8Array): string => bytes.toBase64({ alphabet: 'base64url', omitPadding: true });

export const fromBase64Url = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.fromBase64(s, { alphabet: 'base64url' }) as Uint8Array<ArrayBuffer>;

export async function sha256(text: string): Promise<string> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text))).toHex();
}

export async function hmac(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', utf8(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(text))).toHex();
}

/** 256 random bits, base64url. */
export const randomToken = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

/** One structured log line. Never pass a token, a cookie or what someone asked. */
export function log(msg: string, fields: Record<string, unknown> = {}, level: 'log' | 'warn' | 'error' = 'log'): void {
  const plain = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v instanceof Error ? `${v.name}: ${v.message}` : v]));
  console[level](JSON.stringify({ msg, ...plain }));
}
