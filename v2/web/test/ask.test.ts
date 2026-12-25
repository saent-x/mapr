import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { choose } from '../src/ask';
import { ASKS_PER_DAY, NEURON_CAPS, NEURONS_PER_DAY } from '../src/quota';
import { utcDay } from '../src/util';
import { live } from './fixtures';
import { aiStream, Browser, ingestServer, readSse } from './helpers';

const hits = [live(11, { title: 'Fire in Izmir' }), live(22, { title: 'Port closed' })].map((e) => ({ ...e, score: 0.7 }));
const server = () => ingestServer({ '/v1/search': () => Response.json({ events: hits }) });
const neurons = () => env.DB.prepare('SELECT sum(neurons) AS neurons FROM ai_usage WHERE day = ?').bind(utcDay(Date.now())).first<number>('neurons');
const ask = (b: Browser, json: Record<string, unknown>) => b.fetch('/api/ask', { method: 'POST', json });

describe('choose', () => {
  it('takes the closest six, then the heaviest of the rest that are still on the subject', () => {
    const found = Array.from({ length: 20 }, (_, i) => ({ ...live(i + 1, { severity: i === 15 ? 4 : 2, source_count: i === 12 ? 50 : 1 }), score: i < 18 ? 0.6 - i * 0.005 : 0.3 }));
    found[19]!.severity = 4;
    const ids = choose(found).map((e) => e.id);
    expect(ids.slice(0, 8)).toEqual([1, 2, 3, 4, 5, 6, 16, 13]);
    expect(ids).toHaveLength(12);
    expect(ids).not.toContain(20);
    expect(choose([])).toEqual([]);
  });
});

describe('POST /api/ask', () => {
  it('streams the sources, then a checked, cited answer, and meters it', async () => {
    const http = server();
    let prompt = '';
    const b = new Browser((_, input) => {
      prompt = input.messages[1].content;
      return aiStream(['A fire broke out ', 'in Izmir [1', '1]. The port shut [99].'], 5);
    });
    const res = await ask(b, { q: 'What happened in Izmir?', countries: ['TR'], hours: 48 });
    expect(res.headers.get('content-type')).toMatch('text/event-stream');
    const events = await readSse(res);
    expect(events[0]).toMatchObject({ event: 'sources', data: { events: [{ id: 11, sources: [{ source: 'Wire' }] }, { id: 22 }] } });
    expect(events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('')).toBe('A fire broke out in Izmir [11]. The port shut.');
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { event_ids: [11], usage: { asks_used: 1, asks_limit: ASKS_PER_DAY.signedOut } } });

    const url = new URL(String(http.mock.calls[0]![0]));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ q: 'What happened in Izmir?', country: 'TR', limit: '30', sources: '3' });
    expect(prompt).toContain('[11] Fire in Izmir');
    expect(await neurons()).toBe(15);
  });

  it('gives a repeated question the same answer without asking the model again', async () => {
    server();
    let calls = 0;
    const b = new Browser(() => (calls++, aiStream(['Fire [11].'])));
    const first = (await readSse(await ask(b, { q: 'Izmir fire?' }))).at(-1)!;
    const again = await readSse(await ask(b, { q: '  izmir  FIRE? ' }));
    expect(again.at(-1)!.data).toMatchObject({ id: first.data.id, usage: { asks_used: 1 } });
    expect(again[1]).toEqual({ event: 'delta', data: { text: 'Fire [11].' } });
    expect(calls).toBe(1);
  });

  it('carries the earlier answer into a follow-up', async () => {
    const http = server();
    const prompts: string[] = [];
    const b = new Browser((_, input) => (prompts.push(input.messages[1].content), aiStream(['Fire [11].'])));
    const first = (await readSse(await ask(b, { q: 'Izmir fire?' }))).at(-1)!;
    await (await ask(b, { q: 'Who is hurt?', after: first.data.id })).text();
    expect(prompts[1]).toContain('Earlier question: Izmir fire?\nEarlier answer: Fire .');
    expect(new URL(String(http.mock.calls[1]![0])).searchParams.get('q')).toBe('Izmir fire? Who is hurt?');
  });

  it('answers without the model when nothing matches', async () => {
    ingestServer({ '/v1/search': () => Response.json({ events: [] }) });
    const events = await readSse(await ask(new Browser(), { q: 'Unicorns on Mars' }));
    expect(events.map((e) => e.event)).toEqual(['sources', 'delta', 'done']);
    expect(await neurons()).toBeNull();
  });

  it('stops a visitor at the daily limit and invites them to sign in', async () => {
    server();
    const b = new Browser(() => aiStream(['Fire [11].']));
    for (let i = 0; i < ASKS_PER_DAY.signedOut; i++) expect((await ask(b, { q: `question ${i}` })).status).toBe(200);
    const res = await ask(b, { q: 'one more' });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Sign in to ask more today', code: 'quota' });
  });

  it('pauses when the day’s neurons are gone, visitors first, and does not count the question', async () => {
    server();
    const day = utcDay(Date.now());
    await env.DB.prepare('INSERT INTO ai_usage VALUES (?, ?, ?)').bind(day, 'signedOut', NEURON_CAPS.signedOut).run();
    const visitor = new Browser(() => aiStream(['Fire [11].']));
    const res = await ask(visitor, { q: 'Izmir?' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'ai_paused' });
    expect((await visitor.call<any>('GET', '/api/me')).body.usage.asks_used).toBe(0);

    const member = new Browser(() => aiStream(['Fire [11].']));
    await member.signUp();
    expect((await readSse(await ask(member, { q: 'Izmir?' }))).at(-1)!.event).toBe('done');

    // The whole share is gone: nobody gets more, whoever used it.
    await env.DB.prepare('INSERT INTO ai_usage VALUES (?, ?, ?)').bind(day, 'watch', NEURONS_PER_DAY - NEURON_CAPS.signedOut).run();
    expect((await ask(member, { q: 'Ankara?' })).status).toBe(503);
  });

  it('gives the question back when the archive or the model fails', async () => {
    const b = new Browser();
    ingestServer({});
    const down = await ask(b, { q: 'Izmir?' });
    expect([down.status, await down.json()]).toMatchObject([502, { code: 'upstream' }]);
    server();
    const events = await readSse(await ask(b, { q: 'Izmir?' }));
    expect(events.at(-1)).toMatchObject({ event: 'error', data: { code: 'upstream' } });
    expect((await b.call<any>('GET', '/api/me')).body.usage.asks_used).toBe(0);
  });

  it('rejects bad input', async () => {
    const b = new Browser();
    for (const json of [{}, { q: 'x' }, { q: 'ok', countries: ['Turkey'] }, { q: 'ok', hours: 9999 }, { q: 'a'.repeat(501) }]) expect((await ask(b, json)).status).toBe(400);
    expect((await b.fetch('/api/ask', { method: 'POST', body: 'x'.repeat(70_000) })).status).toBe(400);
  });
});
