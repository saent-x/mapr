import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { validateSources } from '../src/seed.js';

const file = new URL('../../sources/sources.json', import.meta.url);

it('accepts the feed list, which the ingestor loads at every start', () => {
  const feeds = validateSources(JSON.parse(readFileSync(file, 'utf8')));
  expect(feeds.length).toBeGreaterThan(300);
});

it('refuses a list with a mistake in it', () => {
  const ok = { name: 'A', url: 'https://a.example/rss', kind: 'rss' };
  expect(() => validateSources([ok, ok])).toThrow('duplicate url');
  expect(() => validateSources([{ ...ok, name: ' ' }])).toThrow('name missing');
  expect(() => validateSources([{ ...ok, url: 'a.example/rss' }])).toThrow('must be http');
  expect(() => validateSources([{ ...ok, kind: 'atom' }])).toThrow('kind');
});
