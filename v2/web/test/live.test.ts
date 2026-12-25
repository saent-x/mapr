import { evictDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { hub, recentEvent } from '../src/live';
import type { DeskEvent, EventsResponse, LiveMessage, MaprEvent } from '../src/types';
import { ev, hoursAgo, NOW } from './fixtures';
import { Browser, ORIGIN, until } from './helpers';

// Taken afresh for each test: the reset in between ends the old one.
let live = hub(env);
beforeEach(() => {
  live = hub(env);
});
const put = (upsert: MaprEvent[], drop: number[] = [], now = NOW) => live.apply({ upsert, drop, cursor: 'c~1', now });

async function open(path = '/live', b = new Browser()) {
  const res = await b.fetch(path, { headers: { upgrade: 'websocket' } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const got: LiveMessage[] = [];
  const raw: string[] = [];
  ws.addEventListener('message', (m) => {
    raw.push(m.data as string);
    if (m.data !== 'pong') got.push(JSON.parse(m.data as string) as LiveMessage);
  });
  return { ws, got, raw };
}
const events = (ms: LiveMessage[]) => ms.filter((m) => m.type === 'events');
const upserts = (ms: LiveMessage[]): DeskEvent[] => events(ms).flatMap((m) => m.upsert);

describe('LiveHub window', () => {
  it('serves list events without sources, newest first, and full ones by id', async () => {
    await put([ev(1, { last_seen: hoursAgo(3) }), ev(2)]);
    const w = JSON.parse((await live.window(NOW)).body) as EventsResponse;
    expect(w).toMatchObject({ seq: 1, written_at: new Date(NOW).toISOString() });
    expect(w.events.map((e) => e.id)).toEqual([2, 1]);
    expect(w.events[0]).toMatchObject({ regions: ['DE'], source_count: 1 });
    expect(w.events[0]).not.toHaveProperty('sources');
    expect((await recentEvent(env, 2))?.sources).toHaveLength(1);
    expect(await recentEvent(env, 9)).toBeNull();
  });

  it('gives a new number only to a real change', async () => {
    expect(await put([ev(1)])).toEqual({ changed: 1, removed: 0 });
    expect(await put([ev(1)])).toEqual({ changed: 0, removed: 0 });
    expect((await live.health()).seq).toBe(1);
    expect(await put([], [1, 7])).toEqual({ changed: 0, removed: 1 });
    expect((await live.health()).seq).toBe(2);
  });

  it('lets events age out', async () => {
    await put([ev(1), ev(2, { last_seen: hoursAgo(23.5) })]);
    const later = JSON.parse((await live.window(NOW + 3_600_000)).body) as EventsResponse;
    expect(later.events.map((e) => e.id)).toEqual([1]);
  });

  it('ranks the heaviest events first', async () => {
    await put([ev(1, { severity: null }), ev(2, { severity: 3 }), ev(3, { severity: 4 }), ev(4, { severity: 3, source_count: 9 })]);
    expect((await live.top(3, NOW)).map((e) => (JSON.parse(e) as MaprEvent).id)).toEqual([3, 4, 2]);
  });
});

describe('GET /live', () => {
  it('refuses plain requests and other sites', async () => {
    const b = new Browser();
    expect((await b.fetch('/live')).status).toBe(426);
    expect((await b.fetch('/live', { headers: { upgrade: 'websocket', origin: 'https://evil.test' } })).status).toBe(403);
    const { ws } = await open('/live', { fetch: (p: string, i: RequestInit) => b.fetch(p, { ...i, headers: { ...i.headers, origin: ORIGIN } }) } as Browser);
    ws.close();
  });

  it('sends changes to every socket, also after hibernation', async () => {
    const a = await open();
    const b = await open();
    await put([ev(1)]);
    await until(() => a.got.length === 1 && b.got.length === 1);
    expect(a.got[0]).toMatchObject({ type: 'events', seq: 1, remove: [] });
    await evictDurableObject(live, { webSockets: 'hibernate' });
    await put([ev(2)], [1]);
    await until(() => a.got.length === 2);
    expect(a.got[1]).toMatchObject({ seq: 2, remove: [1] });
    a.ws.send('ping');
    await until(() => a.raw.includes('pong'));
    a.ws.close(1000);
    b.ws.close(1000);
    await until(() => a.ws.readyState === WebSocket.CLOSED);
  });

  it('first replays what the page missed since its seq', async () => {
    await put([ev(1), ev(2)]);
    await put([ev(3)], [1]);
    const current = await open('/live?seq=2');
    const behind = await open('/live?seq=1');
    await until(() => behind.got.length === 1);
    expect(behind.got[0]).toMatchObject({ seq: 2, remove: [1] });
    expect(upserts(behind.got).map((e) => e.id)).toEqual([3]);
    expect(current.got).toEqual([]);
  });

  it('asks for a reload when the seq is unknown or too old to replay', async () => {
    await put([ev(1)]);
    const ahead = await open('/live?seq=99');
    await until(() => ahead.got.length === 1);
    expect(ahead.got[0]).toEqual({ type: 'reload' });
    await put([], [1]);
    // A day on, the note that event 1 was taken out is itself gone.
    await put([], [], NOW + 25 * 3_600_000);
    const old = await open('/live?seq=1');
    await until(() => old.got.length === 1);
    expect(old.got[0]).toEqual({ type: 'reload' });
  });

  it('splits a large change, and only the last part moves the seq on', async () => {
    const a = await open();
    await put(Array.from({ length: 250 }, (_, i) => ev(i + 1)));
    await until(() => a.got.length === 3);
    expect(events(a.got).map((m) => [m.seq, m.upsert.length])).toEqual([[0, 100], [0, 100], [1, 50]]);
  });

  it('sends an alert to its owner only, and closes the sockets of the session that signs out', async () => {
    const ada = new Browser();
    const { user } = await ada.signUp();
    const hers = await open('/live', ada);
    const other = await open();
    // A visitor cannot claim to be her.
    const fake = await open('/live', { fetch: (p: string, i: RequestInit) => new Browser().fetch(p, { ...i, headers: { ...i.headers, 'x-mapr-user': user.id } }) } as Browser);
    expect(await live.toUser(user.id, { type: 'reload' })).toBe(1);
    await until(() => hers.got.length === 1);
    expect(other.got.concat(fake.got)).toEqual([]);
    let code = 0;
    hers.ws.addEventListener('close', (e) => {
      code = e.code;
    });
    const laptop = new Browser(undefined, ada.authenticator);
    await laptop.signIn();
    const there = await open('/live', laptop);
    await ada.call('POST', '/api/auth/logout');
    await until(() => code === 4001);
    expect(await live.toUser(user.id, { type: 'reload' })).toBe(1);
    await until(() => there.got.length === 1);
  });
});
