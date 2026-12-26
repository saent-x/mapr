import { describe, expect, it } from 'vitest';
import { check, LlamaWriter, reportsText, type Report } from '../src/write/writer.js';

const report = (title: string, text: string | null = null, outlet = 'Wire A'): Report => ({
  outlet,
  region: 'VE',
  publishedAt: new Date('2026-12-24T10:00:00Z'),
  title,
  text,
});
const QUAKE = [
  report('Terremoto deja más de 4.000 muertos en Venezuela', 'El sismo de magnitud 7,8 sacudió Mérida, dijo el presidente José Pérez.'),
  report('زلزال فنزويلا: ٤٠٠٠ قتيل', null, 'Wire B'),
];
const raw = (o: object = {}) => ({
  headline: 'Earthquake kills more than 4,000 in Venezuela',
  summary: 'A magnitude 7.8 earthquake struck Mérida. More than 4,000 people died, President José Pérez said.',
  place: 'Mérida',
  country: 'Venezuela',
  people: ['José Pérez'],
  organisations: [],
  ...o,
});

describe('check', () => {
  it('keeps what the reports bear out, whatever the number format or digits', () => {
    expect(check(raw(), QUAKE)).toEqual({
      headline: 'Earthquake kills more than 4,000 in Venezuela',
      summary: raw().summary,
      place: 'Mérida',
      country: 'Venezuela',
      people: ['José Pérez'],
      orgs: [],
    });
    expect(check(raw(), [QUAKE[1]!]).headline).toBe(raw().headline); // Arabic digits, no separator
    const money = [report('Presupuesto de 12.500.000 euros')];
    expect(check(raw({ headline: 'Budget of 12.5 million euros approved' }), money).headline).toBe('Budget of 12.5 million euros approved');
  });

  it('drops figures no report contains: the headline, or the sentence', () => {
    const w = check(raw({ headline: 'Earthquake kills 9,300 in Venezuela', summary: 'It struck Mérida. Some 9,300 people died. Rescuers are searching.' }), QUAKE);
    expect(w.headline).toBeNull();
    expect(w.summary).toBe('It struck Mérida. Rescuers are searching.');
  });

  it('drops people no report names, outlets, single words and doubles', () => {
    const latin = [QUAKE[0]!];
    const w = check(raw({ people: ['José Pérez', 'Jose Perez', 'Ana Gómez', 'President'], organisations: ['Wire A', 'Red Cross', 'red cross', 'José Pérez'] }), latin);
    expect(w.people).toEqual(['José Pérez']);
    expect(w.orgs).toEqual(['Red Cross']);
    // Another script cannot be checked letter by letter.
    expect(check(raw({ people: ['Vladimir Putin'] }), [report('Путин прибыл в Пекин')]).people).toEqual(['Vladimir Putin']);
  });

  it('reads "null" and "unknown" as no place', () => {
    expect(check(raw({ place: 'null', country: 'Unknown' }), QUAKE)).toMatchObject({ place: null, country: null });
  });
});

describe('LlamaWriter', () => {
  const model = (...contents: string[]) => {
    const sent: Array<{ temperature: number; messages: Array<{ content: string }> }> = [];
    const f = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ choices: [{ message: { content: contents.shift() }, finish_reason: 'stop' }] });
    }) as unknown as typeof fetch;
    return { sent, f };
  };

  it('sends the reports and returns the checked answer', async () => {
    const { sent, f } = model(JSON.stringify(raw()));
    expect(await new LlamaWriter('http://writer:8080/', 1000, f).write(QUAKE)).toMatchObject({ headline: raw().headline });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messages[1]!.content).toBe(reportsText(QUAKE));
    expect(reportsText(QUAKE)).toContain('[Wire A, VE, 2026-12-24] Terremoto deja');
  });

  it('asks once more when the headline fails the check, and keeps the better parts', async () => {
    const { sent, f } = model(JSON.stringify(raw({ headline: 'Earthquake kills 77,000 in Venezuela' })), JSON.stringify(raw({ summary: 'Some 77,000 died.' })));
    expect(await new LlamaWriter('http://writer:8080', 1000, f).write(QUAKE)).toMatchObject({ headline: raw().headline, summary: raw().summary });
    expect(sent.map((s) => s.temperature)).toEqual([0.1, 0.7]);
  });

  it('throws on a cut-off answer so the job is retried', async () => {
    await expect(new LlamaWriter('http://writer:8080', 1000, model('{"headline": "Ear').f).write(QUAKE)).rejects.toThrow('not JSON');
  });
});
