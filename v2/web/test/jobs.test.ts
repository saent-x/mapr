import { env } from 'cloudflare:workers';
import { createScheduledController } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker, { sweep, tick } from '../src/index';
import { pick, writeBrief } from '../src/brief';
import type { ChangedEvent } from '../src/ingest';
import { hub } from '../src/live';
import { syncPins } from '../src/pins';
import { SHARES } from '../src/quota';
import type { Alert, Brief, SavedEvent } from '../src/types';
import { DAY, MINUTE, utcDay } from '../src/util';
import { matchText } from '../src/watches';
import { ev, live } from './fixtures';
import { aiStream, Browser, eventsPage, ingestServer } from './helpers';

const alertsOf = async (b: Browser) => (await b.call<{ alerts: Alert[] }>('GET', '/api/alerts')).body.alerts;
const count = (t: string) => env.DB.prepare(`SELECT count(*) AS n FROM ${t}`).first<number>('n');

describe('watches made of filters', () => {
  it('alert once per event as the news arrives', async () => {
    const b = new Browser();
    await b.signUp();
    await b.call('POST', '/api/watches', { query: 'severe news in Ukraine', countries: ['UA'], min_severity: 3 });
    await b.call('POST', '/api/watches', { query: 'Mali', countries: ['ML'], notify: false });
    let page = [live(1, { severity: 3 }), live(2, { severity: 2 }), live(3, { severity: 4, country: 'ML' })];
    ingestServer({ '/v1/events': () => eventsPage(page) });
    await tick(env, Date.now());
    expect((await alertsOf(b)).map((a) => a.event.id)).toEqual([1]);
    page = [live(1, { severity: 3, source_count: 5 }), live(2, { severity: 3 })];
    await tick(env, Date.now());
    expect((await alertsOf(b)).map((a) => a.event.id).sort()).toEqual([1, 2]);
  });

  it('keep alerts and saved events up to date as the story develops', async () => {
    const b = new Browser();
    await b.signUp();
    await b.call('POST', '/api/watches', { query: 'Ukraine', countries: ['UA'] });
    let page = [live(1, { title: 'Вибух у Харкові' }), live(2)];
    ingestServer({ '/v1/events': () => eventsPage(page), '/v1/pins': () => new Response(null, { status: 204 }) });
    await tick(env, Date.now());
    await b.call('PUT', '/api/saved/1', { note: 'mine' });
    page = [live(1, { title: 'Explosion in Kharkiv', title_original: 'Вибух у Харкові' })];
    await tick(env, Date.now());
    expect((await alertsOf(b)).map((a) => a.event.title).sort()).toEqual(['Event 2', 'Explosion in Kharkiv']);
    expect((await b.call<any>('GET', '/api/saved')).body.saved).toMatchObject([{ note: 'mine', event: { id: 1, title: 'Explosion in Kharkiv' } }]);
  });

  it('alert on the next round when the first could not be stored', async () => {
    const b = new Browser();
    await b.signUp();
    await b.call('POST', '/api/watches', { query: 'Ukraine', countries: ['UA'] });
    ingestServer({ '/v1/events': () => eventsPage([live(1)]) });
    const broken = { ...env, DB: { prepare: () => { throw new Error('D1 is down'); } } as unknown as D1Database };
    await expect(tick(broken, Date.now())).rejects.toThrow('D1 is down');
    await tick(env, Date.now());
    expect(await alertsOf(b)).toHaveLength(1);
  });
});

describe('events that turn out to be one story', () => {
  const merged = (id: number, into: number) => ({ ...live(id, { relevant: false }), merged_into: into });
  const savedBy = async (b: Browser) => (await b.call<{ saved: SavedEvent[] }>('GET', '/api/saved')).body.saved.map((s) => [s.event.id, s.event.title, s.note]);

  it('take alerts, saved events, notes and pins along to the one that stays', async () => {
    let page: ChangedEvent[] = [live(1), live(2), live(3), live(4)];
    const pins: string[] = [];
    ingestServer({ '/v1/events': () => eventsPage(page), '/v1/pins': (url, init) => (pins.push(`${init!.method} ${url.pathname}`), new Response(null, { status: 204 })) });
    const [ada, bob] = [new Browser(), new Browser()];
    for (const b of [ada, bob]) await b.signUp();
    await ada.call('POST', '/api/watches', { query: 'Ukraine', countries: ['UA'] });
    await tick(env, Date.now());
    await ada.call('PUT', '/api/saved/1', { note: 'from one' });
    await ada.call('PUT', '/api/saved/3', { note: 'from three' });
    await bob.call('PUT', '/api/saved/1', {});
    for (const b of [ada, bob]) await b.settled();

    // 1 became part of 2, which then became part of 3.
    page = [merged(1, 2), merged(2, 3), { ...live(3, { title: 'One story', source_count: 9 }), merged_into: null }];
    await tick(env, Date.now());
    expect(await savedBy(ada)).toEqual([[3, 'One story', 'from three\nfrom one']]);
    expect(await savedBy(bob)).toEqual([[3, 'One story', '']]);
    expect((await alertsOf(ada)).map((a) => a.event.id).sort()).toEqual([3, 4]);
    const desk = (await hub(env).window(Date.now())).body;
    expect(JSON.parse(desk).events.map((e: { id: number }) => e.id).sort()).toEqual([3, 4]);
    expect(desk).not.toContain('merged_into');

    pins.length = 0;
    await syncPins(env);
    expect(pins).toEqual(['PUT /v1/pins/3']);
    for (const b of [ada, bob]) (await b.call('DELETE', '/api/saved/3'), await b.settled());
    expect(pins).toEqual(['PUT /v1/pins/3', 'DELETE /v1/pins/3']);
  });

  it('move on the next round when the first could not be stored', async () => {
    let page: ChangedEvent[] = [live(1), live(2)];
    ingestServer({ '/v1/events': () => eventsPage(page), '/v1/pins': () => new Response(null, { status: 204 }) });
    const b = new Browser();
    await b.signUp();
    await tick(env, Date.now());
    await b.call('PUT', '/api/saved/1', {});
    page = [merged(1, 2)];
    const broken = { ...env, DB: { prepare: () => { throw new Error('D1 is down'); } } as unknown as D1Database };
    await expect(tick(broken, Date.now())).rejects.toThrow('D1 is down');
    page = [];
    await tick(env, Date.now());
    expect((await savedBy(b)).map(([id]) => id)).toEqual([2]);
    expect((await hub(env).unmatched()).merges).toEqual([]);
  });

  it('are saved and let go under either id', async () => {
    ingestServer({ '/v1/events/1': () => Response.json({ event: live(2), related: [] }), '/v1/pins': () => new Response(null, { status: 204 }) });
    const b = new Browser();
    await b.signUp();
    expect((await b.call('PUT', '/api/saved/1', { note: 'mine' })).status).toBe(201);
    expect((await b.call('PUT', '/api/saved/1', {})).status).toBe(201);
    expect(await savedBy(b)).toEqual([[2, 'Event 2', 'mine']]);
    expect((await b.call('DELETE', '/api/saved/1')).status).toBe(200);
    expect(await savedBy(b)).toEqual([]);
  });
});

describe('watches with free words', () => {
  const setup = async () => {
    const verdicts: Record<string, number> = { 'Tanker hit off Hodeidah': 0.9, 'Port strike in Oslo': 0.2 };
    const asked: string[] = [];
    const b = new Browser((_, input) => {
      const { event } = JSON.parse(input.state);
      asked.push(event);
      return { answers: { q: { noul: verdicts[event] } }, usage: { input_tokens: 300 } };
    });
    await b.signUp();
    await b.call('POST', '/api/watches', { query: 'attacks on shipping', text: 'attacks on shipping' });
    const http = ingestServer({
      '/v1/search': () => Response.json({ events: [{ ...live(1, { title: 'Tanker hit off Hodeidah' }), score: 0.7 }, { ...live(2, { title: 'Port strike in Oslo' }), score: 0.5 }, { ...live(3, { title: 'Bakery opens' }), score: 0.3 }] }),
    });
    return { b, asked, http };
  };

  it('ask Clef once about each event near the words, and alert on a yes', async () => {
    const { b, asked, http } = await setup();
    expect(await matchText(b.env, Date.now())).toBe(1);
    expect((await alertsOf(b)).map((a) => a.event.title)).toEqual(['Tanker hit off Hodeidah']);
    expect(new URL(String(http.mock.calls[0]![0])).searchParams.has('changed_since')).toBe(true);
    expect(await matchText(b.env, Date.now())).toBe(0);
    expect(asked).toHaveLength(2);
  });

  it('hold the news while the day’s neurons are gone, then catch up', async () => {
    const { b, asked } = await setup();
    const before = await env.DB.prepare('SELECT checked_to FROM watches').first('checked_to');
    await env.DB.prepare('INSERT INTO ai_usage VALUES (?, ?, ?)').bind(utcDay(Date.now()), 'watch', SHARES.watch.most).run();
    expect(await matchText(b.env, Date.now())).toBe(0);
    expect(asked).toEqual([]);
    expect(await env.DB.prepare('SELECT checked_to FROM watches').first('checked_to')).toBe(before);
    expect(await matchText(b.env, Date.now() + DAY)).toBe(1);
  });
});

describe('the daily brief', () => {
  const fill = () => hub(env).apply({ upsert: Array.from({ length: 10 }, (_, i) => live(i + 1, { country: ['UA', 'YE', 'SD', 'FR', 'BR'][i % 5]!, severity: 3 })), drop: [], cursor: 'c~1', now: Date.now() });

  it('is written once a day, cited, and served to everyone', async () => {
    await fill();
    let calls = 0;
    const b = new Browser(() => (calls++, aiStream(['Kyiv was hit [1].\n\nTaiz is besieged [2].\n\nFloods in Brazil [5, 77].'])));
    expect(await writeBrief(b.env, Date.now())).toBe(true);
    expect(await writeBrief(b.env, Date.now())).toBe(false);
    expect(calls).toBe(1);
    const { brief } = (await b.call<{ brief: Brief }>('GET', '/api/brief')).body;
    expect(brief).toMatchObject({ day: utcDay(Date.now()), text: 'Kyiv was hit [1].\n\nTaiz is besieged [2].\n\nFloods in Brazil [5].' });
    expect(brief.events.map((e) => e.id).sort()).toEqual([1, 2, 5]);
  });

  it('is not published when it cites next to nothing', async () => {
    await fill();
    const b = new Browser(() => aiStream(['Many things happened.']));
    await expect(writeBrief(b.env, Date.now())).rejects.toThrow('cites only 0');
    expect((await b.call<{ brief: null }>('GET', '/api/brief')).body.brief).toBeNull();
  });

  it('takes at most two events from one country', () => {
    const events = Array.from({ length: 6 }, (_, i) => ev(i, { country: i < 5 ? 'UA' : 'FR' }));
    expect(pick(events).map((e) => e.id)).toEqual([0, 1, 5]);
  });
});

describe('housekeeping', () => {
  it('retries a pin the server did not take', async () => {
    await env.DB.prepare('INSERT INTO pins (event_id, want) VALUES (5, 1)').run();
    ingestServer({});
    await syncPins(env);
    expect(await env.DB.prepare('SELECT synced, tries FROM pins').first()).toEqual({ synced: 0, tries: 1 });
    ingestServer({ '/v1/pins/5': () => new Response(null, { status: 204 }) });
    await syncPins(env);
    expect(await env.DB.prepare('SELECT synced FROM pins').first('synced')).toBe(0);
    await syncPins(env, Date.now() + 5 * MINUTE);
    expect(await env.DB.prepare('SELECT synced FROM pins').first('synced')).toBe(1);
  });

  it('sweeps what has expired and leaves what has not', async () => {
    const b = new Browser();
    await b.signUp();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ceremonies (id, kind, challenge, expires_at) VALUES ('old', 'login', 'x', ?)").bind(now - 1),
      env.DB.prepare("INSERT INTO answers VALUES ('a', 'k', 'q', 't', '[]', ?), ('b', 'k', 'q', 't', '[]', ?)").bind(now - 31 * DAY, now),
      env.DB.prepare('INSERT INTO asks VALUES (?, ?, 1), (?, ?, 1)').bind(utcDay(now - 5 * DAY), 'x', utcDay(now), 'x'),
    ]);
    await sweep(env.DB, now);
    expect([await count('ceremonies'), await count('answers'), await count('asks'), await count('sessions')]).toEqual([0, 1, 1, 1]);
  });

  it('runs each cron', async () => {
    ingestServer({ '/v1/events': () => eventsPage([live(1)]) });
    for (const cron of ['* * * * *', '*/5 * * * *', '7 5-8 * * *']) await worker.scheduled(createScheduledController({ cron, scheduledTime: new Date() }) as never, env);
    expect((await hub(env).health()).events).toBe(1);
  });
});
