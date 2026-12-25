import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { EventsPage, PageQuery } from '../src/ingest';
import { hub } from '../src/live';
import { cursorTime, runSync } from '../src/sync';
import type { EventsResponse, MaprEvent } from '../src/types';
import { ev, hoursAgo, NOW } from './fixtures';

/** In-process stand-in for GET /v1/events with the server's cursor semantics. */
function fakeIngest(rows: MaprEvent[]) {
  const calls: Array<PageQuery & { limit: number }> = [];
  const key = (e: MaprEvent) => [Date.parse(e.updated_at), e.id] as const;
  const gt = (a: readonly [number, number], b: readonly [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  return {
    rows,
    calls,
    async events(q: PageQuery, limit: number): Promise<EventsPage> {
      calls.push({ ...q, limit });
      const after: [number, number] = 'after' in q ? [cursorTime(q.after), Number(q.after.split('~')[1])] : [Date.parse(q.since), 0];
      const events = [...rows]
        .sort((a, b) => key(a)[0] - key(b)[0] || a.id - b.id)
        .filter((e) => gt(key(e), after))
        .slice(0, limit);
      const last = events.at(-1);
      const next = last ? `${last.updated_at}~${last.id}` : `${new Date(after[0]).toISOString()}~${after[1]}`;
      return { count: events.length, next, more: events.length === limit, events };
    },
  };
}

// Taken afresh for each test: the reset in between ends the old one.
let live = hub(env);
beforeEach(() => {
  live = hub(env);
});
const windowIds = async (now = NOW) => ((JSON.parse((await live.window(now)).body) as EventsResponse).events.map((e) => e.id)).sort((a, b) => a - b);

describe('runSync', () => {
  it('starts 24 hours back, then pages from the cursor while there is more', async () => {
    const up = fakeIngest(Array.from({ length: 7 }, (_, i) => ev(i + 1, { updated_at: hoursAgo(10 - i) })));
    const r = await runSync({ ingest: up, hub: live, now: NOW, pageLimit: 3 });
    expect(up.calls[0]).toEqual({ since: hoursAgo(24), limit: 3 });
    expect(up.calls.slice(1).every((c) => 'after' in c)).toBe(true);
    expect(r).toMatchObject({ pages: 3, received: 7, removed: 0, more: false });
    expect(r.changed).toHaveLength(7);
    expect(await windowIds()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await live.cursor()).toBe(`${hoursAgo(4)}~7`);
  });

  it('carries on from the stored cursor and reports only real changes', async () => {
    const up = fakeIngest([ev(1), ev(2)]);
    await runSync({ ingest: up, hub: live, now: NOW });
    expect((await runSync({ ingest: up, hub: live, now: NOW })).received).toBe(0);
    up.rows[0] = ev(1, { updated_at: hoursAgo(0.5), source_count: 2 });
    const r = await runSync({ ingest: up, hub: live, now: NOW });
    expect(r.changed.map((e) => e.id)).toEqual([1]);
  });

  it('keeps unscored events out, and takes out one that turns irrelevant', async () => {
    const up = fakeIngest([ev(1), ev(2, { relevant: null, severity: null }), ev(3, { relevant: false })]);
    expect((await runSync({ ingest: up, hub: live, now: NOW })).removed).toBe(0);
    expect(await windowIds()).toEqual([1]);
    up.rows[0] = ev(1, { relevant: false, updated_at: hoursAgo(0.5) });
    up.rows[1] = ev(2, { updated_at: hoursAgo(0.4) });
    const r = await runSync({ ingest: up, hub: live, now: NOW });
    expect(r.removed).toBe(1);
    expect(await windowIds()).toEqual([2]);
  });

  it('leaves out an old story whose score changed today', async () => {
    const up = fakeIngest([ev(1, { last_seen: hoursAgo(30), updated_at: hoursAgo(1) })]);
    expect((await runSync({ ingest: up, hub: live, now: NOW })).changed).toEqual([]);
    expect(await windowIds()).toEqual([]);
  });

  it('keeps the pages it got when a later one fails, and resumes there', async () => {
    const up = fakeIngest(Array.from({ length: 5 }, (_, i) => ev(i + 1, { updated_at: hoursAgo(5 - i) })));
    const flaky = {
      n: 0,
      events(q: PageQuery, limit: number) {
        if (++this.n === 2) throw new Error('tunnel down');
        return up.events(q, limit);
      },
    };
    await expect(runSync({ ingest: flaky, hub: live, now: NOW, pageLimit: 2 })).rejects.toThrow('tunnel down');
    expect(await windowIds()).toEqual([1, 2]);
    expect((await runSync({ ingest: flaky, hub: live, now: NOW, pageLimit: 2 })).received).toBe(3);
    expect(await windowIds()).toEqual([1, 2, 3, 4, 5]);
  });

  it('stops at maxPages and says there is more', async () => {
    const up = fakeIngest(Array.from({ length: 5 }, (_, i) => ev(i + 1, { updated_at: hoursAgo(5 - i) })));
    expect(await runSync({ ingest: up, hub: live, now: NOW, pageLimit: 1, maxPages: 2 })).toMatchObject({ pages: 2, more: true });
  });

  it('restarts at the window edge when the cursor is older than the window', async () => {
    const up = fakeIngest([ev(1)]);
    await runSync({ ingest: up, hub: live, now: NOW });
    await runSync({ ingest: up, hub: live, now: NOW + 48 * 3_600_000 });
    expect(up.calls.at(-1)).toMatchObject({ since: hoursAgo(-24) });
  });
});

describe('cursorTime', () => {
  it('reads microseconds and rejects junk', () => {
    expect(cursorTime('2026-10-24T12:00:00.123456Z~9')).toBe(Date.parse('2026-10-24T12:00:00.123Z'));
    expect(cursorTime('junk')).toBeNaN();
  });
});
