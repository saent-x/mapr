import { describe, expect, it } from 'vitest';
import { gdeltUrl, parseGdelt } from '../src/feeds/gdelt.js';
import { MAX_INTERVAL, MIN_INTERVAL, nextInterval, retryDelay } from '../src/ingest/poller.js';

describe('poll pace', () => {
  it('speeds up for busy feeds and slows down for quiet ones, within bounds', () => {
    let m: number | null = null;
    for (let i = 0; i < 10; i++) m = nextInterval(m, 20);
    expect(m).toBe(MIN_INTERVAL);
    expect(nextInterval(20, 1)).toBe(20);
    for (let i = 0; i < 20; i++) m = nextInterval(m, 0);
    expect(m).toBe(MAX_INTERVAL);
  });

  it('leaves a failing feed alone for longer each time, up to a day, or as long as it asks', () => {
    expect([1, 2, 3, 4, 7, 50].map((n) => retryDelay(n))).toEqual([30, 60, 120, 240, 1440, 1440]);
    expect(retryDelay(1, 7200)).toBe(120);
  });
});

describe('GDELT', () => {
  const NOW = new Date('2026-12-25T03:00:00Z');

  it('builds an article-list request for the query', () => {
    const u = new URL(gdeltUrl('theme:TERROR OR theme:PROTEST'));
    expect(u.searchParams.get('query')).toBe('theme:TERROR OR theme:PROTEST');
    expect(u.searchParams.get('format')).toBe('json');
  });

  it('reads articles, each from its own outlet, with the headline put back together', () => {
    const items = parseGdelt(
      JSON.stringify({
        articles: [
          { url: 'https://www.example.com.tr/a', title: 'Quake hits Iran , 12 dead : officials say it \' s over', seendate: '20261225T021500Z', domain: 'www.example.com.tr' },
          { url: 'https://b.example/b', title: 'Anti - government protest ( photos )', seendate: '20261225T020000Z', domain: 'b.example' },
          { url: 'ftp://b.example/c', title: 'x', domain: 'b.example' },
        ],
      }),
      NOW,
    );
    expect(items.map((i) => [i.outlet, i.title])).toEqual([
      ['example.com.tr', "Quake hits Iran, 12 dead: officials say it's over"],
      ['b.example', 'Anti-government protest (photos)'],
    ]);
    expect(items[0]!.publishedAt?.toISOString()).toBe('2026-12-25T02:15:00.000Z');
  });

  it('reports the plain-text errors it sends with status 200', () => {
    expect(() => parseGdelt('Timespan is too short.')).toThrow('Timespan is too short');
    expect(parseGdelt('{}')).toEqual([]);
  });
});
