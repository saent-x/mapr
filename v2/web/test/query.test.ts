import { beforeAll, describe, expect, it } from 'vitest';
import { countryInText, fold, place, placeName, setPlaces } from '../src/client/geo';
import rows from '../src/client/geo/places.json';
import { byCountry, followsUp, matches, parseQuery, targets, without } from '../src/client/query';
import type { DeskEvent } from '../src/types';

const now = Date.parse('2026-11-22T01:00:00Z');
const ev = (id: number, over: Partial<DeskEvent>): DeskEvent => ({
  id, title: '', summary: null, first_seen: '2026-11-22T00:00:00Z', last_seen: '2026-11-22T00:00:00Z', updated_at: '2026-11-22T00:00:00Z',
  severity: 2, severity_conf: null, relevant: true, relevance_conf: null, category: 'conflict', place: null, country: null, lat: null, lon: null,
  source_count: 1, article_count: 1, regions: [], ...over,
});

beforeAll(() => {
  setPlaces(rows as Parameters<typeof setPlaces>[0]);
});

describe('placing events', () => {
  it('finds countries in headlines, longest name first, never "us" the pronoun', () => {
    expect(countryInText('Clashes in South Sudan border town')).toBe('SS');
    expect(countryInText('Army ambush in Niger kills 12')).toBe('NE');
    expect(countryInText('Nigeria raises fuel price')).toBe('NG');
    expect(countryInText('US warned supplying submarines')).toBe('US');
    expect(countryInText('Tell us what you saw')).toBeNull();
  });

  it('uses the event’s own place, then its title, then the one country that reports it', () => {
    expect(place(ev(1, { country: 'YE', place: 'Taiz', lat: 13.6, lon: 44 }))).toEqual({ point: [44, 13.6], country: 'YE' });
    expect(place(ev(2, { title: 'Floods hit Malaysia' })).country).toBe('MY');
    expect(place(ev(3, { title: 'Minister resigns', regions: ['BR', 'GLOBAL'] })).country).toBe('BR');
    expect(place(ev(4, { title: 'Minister resigns', regions: ['BR', 'PT'] })).country).toBeNull();
  });

  it('does not pin an event on the middle of a country', () => {
    const e = ev(5, { country: 'FR', place: 'France', lat: 46.2, lon: 2.2, geo_precision: 'country' });
    expect(place(e)).toEqual({ point: null, country: 'FR' });
    expect(placeName(e)).toBe('France');
  });
});

describe('reading a question', () => {
  it('reads categories, countries, regions, severity and hours', () => {
    const q = parseQuery('Armed clashes in Mali, last 6 hours, high');
    expect([...q.categories]).toEqual(['conflict']);
    expect([...q.countries]).toEqual(['ML']);
    expect(q.hours).toBe(6);
    expect(q.minSeverity).toBe(3);
    expect(q.words).toEqual([]);
    expect(q.question).toBe(false);
  });

  it.each([
    ['protests this week', 168],
    ['quakes in the last 3 days', 72],
    ['yesterday in Iran', 48],
    ['past two weeks in Chile', 336],
    ['the last 90 days', 720],
  ])('%s looks back %i hours', (text, hours) => {
    expect(parseQuery(text).hours).toBe(hours);
    expect(parseQuery(text).words).toEqual([]);
  });

  it('tells a strike from an air strike', () => {
    expect([...parseQuery('strike action in France').categories]).toEqual(['unrest']);
    expect([...parseQuery('air strike in Yemen').categories]).toEqual(['conflict']);
  });

  it('reads severity words by what they mean', () => {
    expect(parseQuery('critical events').minSeverity).toBe(4);
    expect(parseQuery('highly critical').minSeverity).toBe(4);
    expect(parseQuery('high and critical').minSeverity).toBe(3);
    expect(parseQuery('severe weather').minSeverity).toBe(3);
  });

  it('knows cities, and lets a country win over a town of its name', () => {
    expect(parseQuery('attacks near Kharkiv').place?.a2).toBe('UA');
    expect(parseQuery('bogota protests').place?.name).toBe('Bogotá');
    const jamaica = parseQuery('storms in Jamaica');
    expect(jamaica.place).toBeNull();
    expect([...jamaica.countries]).toEqual(['JM']);
  });

  it('takes peoples as countries only when no place is named', () => {
    expect([...parseQuery('Russian losses').countries]).toEqual(['RU']);
    expect([...parseQuery('Russian drones over Ukraine').countries]).toEqual(['UA']);
  });

  it('knows a question from a topic', () => {
    expect(parseQuery('What is happening in Sudan?').question).toBe(true);
    expect(parseQuery('Sudan').question).toBe(false);
    expect(parseQuery('What is happening in Sudan?').words).toEqual([]);
  });

  it('covers every country of a region', () => {
    const q = parseQuery('protests in the Middle East');
    expect(q.region).toBe('middle east');
    expect(targets(q)).toContain('IR');
    expect(targets(q)).not.toContain('GE');
  });

  it('takes one part back out and leaves a sentence that reads', () => {
    const q = parseQuery('attacks in Ukraine last 7 days');
    const part = (kind: string) => q.parts.find((p) => p.kind === kind)!;
    expect(without(q, part('time'))).toBe('attacks in Ukraine');
    expect(without(q, part('country'))).toBe('attacks last 7 days');
    expect(without(q, part('category'))).toBe('Ukraine last 7 days');
  });
});

describe('matching events', () => {
  it('filters by place, category, words and time', () => {
    const q = parseQuery('conflict in Sudan');
    expect(matches(q, ev(20, { title: 'Shelling in Khartoum' }), now)).toBe(true);
    expect(matches(q, ev(21, { title: 'Shelling in Kharkiv' }), now)).toBe(false);
    expect(matches(q, ev(22, { title: 'Election in Sudan', category: 'political' }), now)).toBe(false);
    expect(matches(parseQuery('flood'), ev(23, { title: 'Flood relief centres ready', category: 'weather' }), now)).toBe(true);
    expect(matches(parseQuery('last 1 hour'), ev(24, { last_seen: '2026-11-21T20:00:00Z' }), now)).toBe(false);
  });

  it('keeps what the server found by meaning, but still by the other filters', () => {
    const q = parseQuery('submarine cable in Taiwan');
    const e = ev(30, { title: 'Undersea link cut', country: 'TW' });
    expect(matches(q, e, now)).toBe(false);
    expect(matches(q, e, now, new Set([30]))).toBe(true);
    expect(matches(q, ev(31, { title: 'Undersea link cut', country: 'JP' }), now, new Set([31]))).toBe(false);
  });

  it('counts by country, busiest first', () => {
    expect(byCountry([ev(40, { country: 'IR' }), ev(41, { country: 'IQ', severity: 3 }), ev(42, { country: 'IQ' })])).toEqual([
      { a2: 'IQ', name: 'Iraq', count: 2, high: 1 },
      { a2: 'IR', name: 'Iran', count: 1, high: 0 },
    ]);
  });
});

it('folds accents and case', () => expect(fold('Türkiye')).toBe('turkiye'));

describe('follow-ups', () => {
  it('leans on the last answer only when the question points back', () => {
    for (const q of ['Why?', 'And in Khartoum?', 'What about Sudan?', 'How many died there?', 'Who is behind it?', 'Did they respond this week?']) expect(followsUp(parseQuery(q)), q).toBe(true);
    for (const q of ['What happened in Jakarta?', 'Are there protests in France?', 'Is there unrest this week?', 'What is the biggest story today?', 'When did they attack Kyiv?']) expect(followsUp(parseQuery(q)), q).toBe(false);
  });

  it('names every country of a region', () => {
    const sahel = targets(parseQuery('attacks in the Sahel'));
    expect(sahel).toEqual(expect.arrayContaining(['ML', 'NE', 'BF', 'TD']));
    expect(sahel.length).toBeLessThanOrEqual(120);
    for (const r of ['africa', 'europe', 'asia']) expect(targets(parseQuery(`news in ${r}`)).length).toBeLessThanOrEqual(120);
  });
});
