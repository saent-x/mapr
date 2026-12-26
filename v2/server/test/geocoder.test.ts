import { describe, expect, it } from 'vitest';
import { HttpGeocoder } from '../src/geo/client.js';

const respond = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;

describe('HttpGeocoder', () => {
  it('posts the event and cleans the result', async () => {
    const sent: unknown[] = [];
    const answers = [
      { place: 'Kharkiv', country: 'UA', lat: 49.98, lon: 36.25, precision: 'city', confidence: 0.9 },
      { place: '', country: 'ukraine', lat: 200, lon: 36, precision: 'planet', confidence: 7 },
    ];
    const f = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ results: [answers.shift()] }));
    }) as unknown as typeof fetch;
    const g = new HttpGeocoder('http://embedder:8788/', 1000, f);
    const hint = { place: 'Kharkiv', country: 'Ukraine' };
    expect(await g.geocode({ texts: [{ text: 'a', weight: 3 }], sourceCountries: ['UA'], hint })).toEqual({
      place: 'Kharkiv', country: 'UA', lat: 49.98, lon: 36.25, precision: 'city', confidence: 0.9,
    });
    expect(sent[0]).toEqual({ events: [{ texts: [{ text: 'a', weight: 3 }], source_countries: ['UA'], hint }] });
    expect(await g.geocode({ texts: [{ text: 'b', weight: 1 }], sourceCountries: [], hint: null })).toEqual({
      place: null, country: null, lat: null, lon: null, precision: null, confidence: 1,
    });
  });

  it('throws on HTTP errors and count mismatches', async () => {
    const ev = { texts: [], sourceCountries: [], hint: null };
    await expect(new HttpGeocoder('http://x', 1000, respond(503, { detail: 'geocoder not loaded' })).geocode(ev)).rejects.toThrow('503');
    await expect(new HttpGeocoder('http://x', 1000, respond(200, { results: [] })).geocode(ev)).rejects.toThrow('0 results');
  });
});
