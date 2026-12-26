// GDELT's DOC API: news from tens of thousands of sites in 65 languages, as headlines. A gdelt
// source's `url` is the query; each article counts as its own outlet, the site's domain.

import { parseFeedDate } from './dates.js';
import { FeedParseError, type ParsedItem } from './parse.js';
import { htmlToText, truncate } from './text.js';

const MAX_RECORDS = 100;

export function gdeltUrl(query: string): string {
  const u = new URL('https://api.gdeltproject.org/api/v2/doc/doc');
  u.search = new URLSearchParams({
    query,
    mode: 'ArtList',
    format: 'json',
    timespan: '1h',
    sort: 'HybridRel',
    maxrecords: String(MAX_RECORDS),
  }).toString();
  return u.href;
}

/** GDELT stores headlines tokenised: "Quake hits Iran , 12 dead : officials". */
function detokenise(title: string): string {
  return title
    .replace(/\s+([,.:;!?%)\]”’])/g, '$1')
    .replace(/([([“‘$])\s+/g, '$1')
    .replace(/(\w)\s+'\s*(s|t|re|ve|ll|d|m)\b/g, "$1'$2")
    .replace(/(\w)\s+-\s+(\w)/g, '$1-$2');
}

export function parseGdelt(json: string, now: Date = new Date()): ParsedItem[] {
  let body: { articles?: Array<Record<string, unknown>> };
  try {
    body = JSON.parse(json);
  } catch {
    // Errors come as plain text with status 200.
    throw new FeedParseError(`GDELT: ${htmlToText(json).slice(0, 200)}`);
  }
  const items: ParsedItem[] = [];
  for (const a of body.articles ?? []) {
    const title = truncate(detokenise(htmlToText(String(a.title ?? ''))), 500);
    const link = String(a.url ?? '');
    if (!title || !/^https?:\/\//i.test(link)) continue;
    const outlet = String(a.domain ?? '').replace(/^www\./, '') || null;
    items.push({ title, link, publishedAt: parseFeedDate(a.seendate, now), lead: '', bodyText: '', outlet });
  }
  return items;
}
