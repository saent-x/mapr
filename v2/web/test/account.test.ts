import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { reportMarkdown } from '../src/account';
import { hub } from '../src/live';
import type { Alert, Report, SavedEvent, Watch } from '../src/types';
import { live } from './fixtures';
import { aiStream, Browser, ingestServer, readSse } from './helpers';

const show = (...events: Parameters<ReturnType<typeof hub>['apply']>[0]['upsert']) => hub(env).apply({ upsert: events, drop: [], cursor: 'c~1', now: Date.now() });

describe('signed out', () => {
  it('sees none of it', async () => {
    const b = new Browser();
    for (const path of ['/api/watches', '/api/alerts', '/api/saved', '/api/reports', '/api/me/export']) expect(await b.call('GET', path)).toMatchObject({ status: 401, body: { code: 'signed_out' } });
  });
});

describe('watches', () => {
  const input = { name: 'Red Sea', query: 'shipping in Yemen', text: 'shipping', countries: ['YE'], categories: [], min_severity: 2, notify: true };

  it('are created, changed and deleted by their owner only', async () => {
    const [ada, bob] = [new Browser(), new Browser()];
    await ada.signUp('Ada');
    await bob.signUp('Bob');
    const { status, body } = await ada.call<{ watch: Watch }>('POST', '/api/watches', input);
    expect(status).toBe(201);
    expect(body.watch).toMatchObject({ ...input, last_match_at: null });
    const path = `/api/watches/${body.watch.id}`;
    expect((await bob.call('PATCH', path, { name: 'mine' })).status).toBe(404);
    expect((await bob.call('DELETE', path)).status).toBe(404);
    expect((await ada.call<{ watch: Watch }>('PATCH', path, { min_severity: 3 })).body.watch).toMatchObject({ ...input, min_severity: 3 });
    expect((await ada.call('PATCH', path, { countries: ['yemen'] })).status).toBe(400);
    expect((await ada.call('DELETE', path)).status).toBe(200);
    expect((await ada.call<{ watches: Watch[] }>('GET', '/api/watches')).body.watches).toEqual([]);
  });

  it('need something to match on, and stop at 20', async () => {
    const b = new Browser();
    await b.signUp();
    expect((await b.call('POST', '/api/watches', { query: 'everything' })).status).toBe(400);
    const made = await Promise.all(Array.from({ length: 21 }, (_, i) => b.call('POST', '/api/watches', { query: `q${i}`, text: `q${i}` })));
    expect(made.map((r) => r.status).filter((s) => s === 201)).toHaveLength(20);
  });
});

describe('saved events', () => {
  it('keep their own copy and ask the server to hold the event', async () => {
    const pins: string[] = [];
    ingestServer({ '/v1/pins': (url, init) => (pins.push(`${init!.method} ${url.pathname}`), new Response(null, { status: 204 })) });
    await show(live(7));
    const [ada, bob] = [new Browser(), new Browser()];
    await ada.signUp();
    await bob.signUp();
    expect((await ada.call('PUT', '/api/saved/7', {})).status).toBe(201);
    await ada.settled();
    expect((await ada.call('PUT', '/api/saved/7', { note: 'follow up' })).status).toBe(200);
    expect((await ada.call('PUT', '/api/saved/7', {})).status).toBe(200);
    expect((await ada.call<{ saved: SavedEvent[] }>('GET', '/api/saved')).body.saved).toMatchObject([{ note: 'follow up', event: { id: 7, regions: ['DE'] } }]);
    await bob.call('PUT', '/api/saved/7', {});
    await bob.settled();
    await ada.call('DELETE', '/api/saved/7');
    await ada.settled();
    expect(pins).toEqual(['PUT /v1/pins/7']);
    await bob.call('DELETE', '/api/saved/7');
    await bob.settled();
    expect(pins).toEqual(['PUT /v1/pins/7', 'DELETE /v1/pins/7']);
  });

  it('come from the archive when they have left the desk, and 404 when gone', async () => {
    ingestServer({ '/v1/events/8': () => Response.json({ event: live(8), related: [] }) });
    const b = new Browser();
    await b.signUp();
    expect((await b.call('PUT', '/api/saved/8', {})).status).toBe(201);
    expect((await b.call('PUT', '/api/saved/9', {})).status).toBe(404);
    expect((await b.call('PUT', '/api/saved/nope', {})).status).toBe(404);
  });
});

describe('reports', () => {
  it('keep an answer with its sources and export it as Markdown', async () => {
    ingestServer({ '/v1/search': () => Response.json({ events: [{ ...live(11, { title: 'Fire *in* Izmir' }), score: 1 }] }) });
    const b = new Browser(() => aiStream(['A fire broke out [11].']));
    await b.signUp();
    const done = (await readSse(await b.fetch('/api/ask', { method: 'POST', json: { q: 'What burns?' } }))).at(-1)!;
    const { body } = await b.call<{ report: Report }>('POST', '/api/reports', { answer_id: done.data.id });
    expect(body.report).toMatchObject({ title: 'What burns?', text: 'A fire broke out [11].', events: [{ id: 11 }] });
    const res = await b.fetch(`/api/reports/${body.report.id}/export`);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="mapr-report-\d{4}-\d\d-\d\d\.md"$/);
    expect(await res.text()).toContain('A fire broke out [^1].\n\n[^1]: Fire \\*in\\* Izmir. [Wire](https://example.com/11)');
    const other = new Browser();
    await other.signUp();
    expect((await other.call('GET', `/api/reports/${body.report.id}`)).status).toBe(404);
    expect((await b.call('DELETE', `/api/reports/${body.report.id}`)).status).toBe(200);
    expect((await b.call<{ reports: unknown[] }>('GET', '/api/reports')).body.reports).toEqual([]);
  });

  it('never write a script link or stray markup from a feed', () => {
    const bad = { source: 'x](javascript:1)', region: null, url: 'javascript:alert(1)', title: null, published_at: null, span: null };
    const text = reportMarkdown({ id: '1', title: '<b>', question: 'q', text: 'x [5]', created_at: new Date(0).toISOString(), events: [{ id: 5, title: 't', place: null, country: null, severity: null, category: null, last_seen: '', source_count: 1, sources: [bad] }] });
    expect(text).toContain('[^1]: t. [x\\](javascript:1)]()');
    expect(text).toContain('# \\<b\\>');
    bad.url = 'https://example.com/a)[b](javascript:1)';
    const one = { id: 5, title: 't', place: null, country: null, severity: null, category: null, last_seen: '', source_count: 1, sources: [bad] };
    const closed = reportMarkdown({ id: '1', title: 't', question: 'q', text: '<img src=x> [5]', created_at: new Date(0).toISOString(), events: [one] });
    expect(closed).toContain('(https://example.com/a%29[b]%28javascript:1%29)');
    expect(closed).toContain('\\<img src=x\\> [^1]');
  });
});

describe('the account', () => {
  it('is renamed, exported and deleted with everything in it', async () => {
    await show(live(7));
    ingestServer({ '/v1/pins': () => new Response(null, { status: 204 }) });
    const b = new Browser();
    const { user } = await b.signUp();
    expect((await b.call<any>('PATCH', '/api/me', { name: ' Grace ' })).body.user.name).toBe('Grace');
    const { body } = await b.call<{ watch: Watch }>('POST', '/api/watches', { query: 'Ukraine', countries: ['UA'] });
    await b.call('PUT', '/api/saved/7', {});
    await env.DB.prepare('INSERT INTO alerts (id, user_id, watch_id, event_id, event, created_at) VALUES (?, ?, ?, 7, ?, 1)').bind('a1', user.id, body.watch.id, JSON.stringify(live(7))).run();

    const alerts = (await b.call<{ alerts: Alert[]; unread: number }>('GET', '/api/alerts?unread=1')).body;
    expect(alerts).toMatchObject({ unread: 1, alerts: [{ id: 'a1', watch_name: 'Ukraine', read_at: null }] });
    expect((await b.call<any>('POST', '/api/alerts/read', { ids: ['a1'] })).body.unread).toBe(0);

    const dump = await b.call<any>('GET', '/api/me/export');
    expect(dump.body).toMatchObject({ user: { name: 'Grace' }, watches: [{}], alerts: [{}], saved: [{}], reports: [] });

    expect((await b.call('DELETE', '/api/me')).status).toBe(200);
    expect(b.cookies).toEqual([]);
    for (const t of ['users', 'passkeys', 'sessions', 'watches', 'alerts', 'saved']) expect([t, await env.DB.prepare(`SELECT count(*) AS n FROM ${t}`).first('n')]).toEqual([t, 0]);
    expect(await b.signIn()).toMatchObject({ status: 404 });
  });
});
