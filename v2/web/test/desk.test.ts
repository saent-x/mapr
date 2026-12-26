import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { hub } from '../src/live';
import type { EventResponse, EventsResponse, MaprEvent } from '../src/types';
import { live } from './fixtures';
import { Browser, ingestServer } from './helpers';

const show = (n: number) => hub(env).apply({ upsert: [live(n)], drop: [], cursor: 'c~1', now: Date.now() });

describe('GET /api/events', () => {
  it('serves the window with an ETag and answers 304 when it has not changed', async () => {
    await show(1);
    const b = new Browser();
    const res = await b.fetch('/api/events');
    const body = await res.json<EventsResponse>();
    expect(body).toMatchObject({ seq: 1, events: [{ id: 1 }] });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    await b.settled();
    const again = await b.fetch('/api/events', { headers: { 'if-none-match': res.headers.get('etag')! } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
  });

  it('is empty before the first sync', async () => {
    expect(await (await new Browser().fetch('/api/events')).json()).toEqual({ seq: 0, written_at: null, events: [] });
  });
});

describe('GET /api/events/:id', () => {
  it('prefers the archive, falls back to the desk’s copy, and says when an event is gone', async () => {
    await show(1);
    const b = new Browser();
    ingestServer({ '/v1/events/1': () => Response.json({ event: live(1, { title: 'archive' }), related: [live(2)] }) });
    expect((await b.call<EventResponse>('GET', '/api/events/1')).body).toMatchObject({ event: { title: 'archive' }, related: [{ id: 2 }] });
    await b.settled();
    await show(3);
    ingestServer({ '/v1/events/3': () => new Response(null, { status: 502 }) });
    expect((await b.call<EventResponse>('GET', '/api/events/3')).body).toMatchObject({ event: { id: 3, sources: [{}] }, related: [] });
    expect(await b.call('GET', '/api/events/4')).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });

  it('is kept between readers until the event changes or leaves the desk', async () => {
    let asked = 0;
    let now = live(5, { title: 'first' });
    ingestServer({ '/v1/events/5': () => (asked++, Response.json({ event: now, related: [] })) });
    const b = new Browser();
    const read = async () => {
      const { event } = (await b.call<EventResponse>('GET', '/api/events/5')).body;
      await b.settled();
      return [event.id, event.title];
    };
    const change = (upsert: MaprEvent[], drop: number[]) => hub(env).apply({ upsert, drop, cursor: 'c~1', now: Date.now() });
    await change([now], []);
    expect([await read(), await read(), asked]).toEqual([[5, 'first'], [5, 'first'], 1]);
    now = live(5, { title: 'second' });
    await change([now], []);
    expect([await read(), asked]).toEqual([[5, 'second'], 2]);
    now = live(6, { title: 'merged' });
    await change([], [5]);
    expect([await read(), await read(), asked]).toEqual([[6, 'merged'], [6, 'merged'], 3]);
  });
});

describe('GET /e/:id', () => {
  it('is the page, with the headline for whoever it is shared with', async () => {
    await hub(env).apply({ upsert: [live(1, { title: 'Fire "in" <Izmir>', source_count: 2 })], drop: [], cursor: 'c~1', now: Date.now() });
    const res = await new Browser().fetch('/e/1');
    const html = await res.text();
    expect(html).toContain('<title>Fire "in" &lt;Izmir&gt; · mapr</title>');
    expect(html).toContain('<meta property="og:title" content="Fire &quot;in&quot; &lt;Izmir>">');
    expect(html).toContain('<meta property="og:description" content="Kharkiv, UA · 2 sources">');
    expect(res.headers.has('etag')).toBe(false);
  });

  it('still opens when there is no such event', async () => {
    ingestServer({});
    for (const path of ['/e/9', '/e/x', '/e/1/2']) expect(await (await new Browser().fetch(path)).text()).toContain('<title>mapr</title>');
  });
});

describe('the archive endpoints', () => {
  it('pass on checked parameters only, and share one cached answer', async () => {
    const http = ingestServer({ '/v1/search': () => Response.json({ events: [] }), '/v1/history': () => Response.json({ events: [], truncated: false }) });
    const b = new Browser();
    await b.call('GET', '/api/search?q=Port&country=YE,SA&min_severity=2&junk=1');
    await b.settled();
    await b.call('GET', '/api/search?min_severity=2&country=SA,YE&q=port&junk=2');
    expect(http).toHaveBeenCalledOnce();
    expect(Object.fromEntries(new URL(String(http.mock.calls[0]![0])).searchParams)).toMatchObject({ q: 'Port', country: 'SA,YE', min_severity: '2', limit: '30' });
    expect((await b.call('GET', '/api/history?days=30')).status).toBe(200);
    for (const bad of ['/api/history?days=31', '/api/search?country=Yemen', '/api/search?category=sports', '/api/search?limit=1000']) expect((await b.call('GET', bad)).status).toBe(400);
  });

  it('say so when the server is away, without its details', async () => {
    ingestServer({ '/v1/sources': () => new Response('stack trace', { status: 500 }) });
    expect(await new Browser().call('GET', '/api/sources')).toEqual({ status: 502, body: { error: 'The archive is not answering. Try again soon.', code: 'upstream' } });
  });
});

describe('GET /healthz', () => {
  it('fails until news arrives, and again when it stops', async () => {
    const b = new Browser();
    expect((await b.fetch('/healthz')).status).toBe(503);
    await show(1);
    expect(await b.call('GET', '/healthz')).toMatchObject({ status: 200, body: { ok: true, events: 1 } });
    await hub(env).apply({ upsert: [], drop: [], cursor: 'c~2', now: Date.now() - 11 * 60_000 });
    expect((await b.fetch('/healthz')).status).toBe(503);
  });
});

it('answers unknown API paths with JSON', async () => {
  expect(await new Browser().call('GET', '/api/nope')).toEqual({ status: 404, body: { error: 'Not found', code: 'not_found' } });
});
