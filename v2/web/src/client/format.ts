import type { DeskEvent, EventSource } from '../types';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);
export const num = (n: number) => n.toLocaleString('en');
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
export const title = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** "14:05", and the day in front when it is not today. UTC throughout, as the desk shows it. */
export function when(iso: string | number | null | undefined, now = Date.now()): string {
  const t = typeof iso === 'number' ? iso : ms(iso);
  if (!t) return '';
  const s = new Date(t).toISOString();
  return s.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? s.slice(11, 16) : `${day(t)} ${s.slice(11, 16)}`;
}
export const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const fullDate = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "3m", "5h", "2d". */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  const d = Math.max(0, now - ms(iso));
  if (!ms(iso)) return '';
  if (d < HOUR) return `${Math.max(1, Math.round(d / 60_000))}m`;
  if (d < 2 * DAY) return `${Math.round(d / HOUR)}h`;
  return `${Math.round(d / DAY)}d`;
}

export const coord = ([lon, lat]: [number, number]) => `${Math.abs(lat).toFixed(2)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? 'W' : 'E'}`;

export function safeUrl(u: string): string | undefined {
  try {
    const p = new URL(u);
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : undefined;
  } catch {
    return undefined;
  }
}

const SOCIAL = /(^|\.)(t\.me|telegram\.(me|org)|x\.com|twitter\.com|bsky\.app|bsky\.social|facebook\.com|reddit\.com|tiktok\.com|instagram\.com|youtube\.com|youtu\.be)$|^(mastodon|mstdn)\./;
/** A post by an account rather than a report by an outlet. */
export function isSocial(s: Pick<EventSource, 'url'>): boolean {
  try {
    return SOCIAL.test(new URL(s.url).hostname);
  } catch {
    return false;
  }
}

/** Counts per step over the last `n` steps up to `end`, oldest first. */
export function buckets(times: number[], n: number, step: number, end: number): number[] {
  const out = new Array<number>(n).fill(0);
  for (const t of times) {
    const back = Math.floor((end - t) / step);
    if (back >= 0 && back < n) out[n - 1 - back]!++;
  }
  return out;
}

/** New events in the later half of a window against the earlier half, or null with too few to compare. */
export function trend(events: DeskEvent[], now: number, window = DAY): number | null {
  const half = window / 2;
  let a = 0;
  let b = 0;
  for (const e of events) {
    const age = now - ms(e.first_seen);
    if (age < half) b++;
    else if (age < window) a++;
  }
  return a < 5 ? null : Math.round(((b - a) / a) * 100);
}

export const byRecent = (a: DeskEvent, b: DeskEvent) => ms(b.last_seen) - ms(a.last_seen) || (b.severity ?? 0) - (a.severity ?? 0) || b.id - a.id;
/** Severe first, then widely reported, then recent. */
export const byWeight = (a: DeskEvent, b: DeskEvent) => weight(b) - weight(a) || byRecent(a, b);
export const weight = (e: DeskEvent) => (e.severity ?? 0) * 2 + Math.log2(1 + e.source_count) * 1.5;
export const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);
