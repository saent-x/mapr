import { XMLParser } from 'fast-xml-parser';
import { dateFromUrl, parseFeedDate } from './dates.js';
import { htmlToText, postText, truncate } from './text.js';

export type FeedFormat = 'rss2' | 'atom' | 'rdf';

export interface ParsedItem {
  title: string;
  /** Absolute URL as found (not yet canonicalised). */
  link: string;
  publishedAt: Date | null;
  lead: string;
  bodyText: string;
  /** Who published it, when that is not the feed itself (Google News, GDELT). */
  outlet: string | null;
}

export interface ParsedFeed {
  format: FeedFormat;
  title: string;
  lang: string | null;
  items: ParsedItem[];
}

export class FeedParseError extends Error {
  override name = 'FeedParseError';
}

export const LEAD_CHARS = 400;
/** Enough for the summary writer (jobs/write.ts), the only reader. */
export const BODY_CHARS = 4_000;
export const MAX_ITEMS = 300;

const ARRAY_TAGS = new Set(['item', 'entry', 'link', 'category', 'origLink']);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: false, // HTML entities are decoded later by htmlToText
  isArray: (name) => ARRAY_TAGS.has(name),
});

type Node = Record<string, unknown>;

function txt(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    for (const x of v) {
      const t = txt(x);
      if (t) return t;
    }
    return '';
  }
  if (typeof v === 'object') return txt((v as Node)['#text']);
  return '';
}

function first(...vals: unknown[]): string {
  for (const v of vals) {
    const t = txt(v).trim();
    if (t) return t;
  }
  return '';
}

function absolute(href: string, base: string | undefined): string | null {
  const h = href.trim();
  if (!h) return null;
  try {
    const u = base ? new URL(h, base) : new URL(h);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Atom-style <link href rel type>: prefer rel=alternate (or none) with an HTML type. */
function pickLinkHref(links: unknown): string {
  const arr = Array.isArray(links) ? links : links === undefined ? [] : [links];
  let fallback = '';
  for (const l of arr) {
    if (typeof l === 'string' && l.trim()) return l.trim();
    if (l && typeof l === 'object') {
      const n = l as Node;
      const href = txt(n['@_href']).trim() || txt(n['#text']).trim();
      if (!href) continue;
      const rel = txt(n['@_rel']).toLowerCase();
      const type = txt(n['@_type']).toLowerCase();
      if ((rel === '' || rel === 'alternate') && (type === '' || type.includes('html'))) return href;
      if (!fallback && rel !== 'self' && rel !== 'enclosure' && rel !== 'replies' && rel !== 'edit') fallback = href;
    }
  }
  return fallback;
}

function guidLink(guid: unknown): string {
  if (!guid) return '';
  const n = typeof guid === 'object' ? (guid as Node) : { '#text': guid };
  if (txt(n['@_isPermaLink']).toLowerCase() === 'false') return '';
  const t = txt(n).trim();
  return /^https?:\/\//i.test(t) ? t : '';
}

/** Google News items: "Headline - Outlet", with the outlet in <source> and no text of their own. */
function fromAggregator(link: string, title: string, source: string): { title: string; outlet: string } | null {
  if (!source || !/^https?:\/\/news\.google\.com\//.test(link)) return null;
  const suffix = ` - ${source}`;
  return { title: title.endsWith(suffix) ? title.slice(0, -suffix.length).trim() || title : title, outlet: truncate(source, 120) };
}

/** Many feeds open the description with the headline again. */
function withoutTitle(text: string, title: string): string {
  if (!text.toLowerCase().startsWith(title.toLowerCase())) return text;
  return text.slice(title.length).replace(/^[\s.:|–—-]+/, '');
}

/** Too little to be a headline; length first, as some scripts have no spaces. */
const isStub = (s: string) => s.length < 20 && s.split(/\s+/).length < 3;

/** The first sentence, or as many whole words as fit. */
function opening(text: string): string {
  if (text.length <= 140) return text;
  return /^.{30,139}?[.!?](?=\s)/su.exec(text)?.[0] ?? `${truncate(text, 139)}…`;
}

function makeItem(
  raw: { title: string; link: string; date: string; summary: string; content: string; source?: string },
  base: string | undefined,
  now: Date,
): ParsedItem | null {
  const link = absolute(raw.link, base);
  if (!link) return null;
  const publishedAt = parseFeedDate(raw.date, now) ?? dateFromUrl(link, now);
  let title = htmlToText(raw.title);
  const agg = fromAggregator(link, title, htmlToText(raw.source));
  if (agg) {
    // Google also indexes home, section and author pages: "World", "All News", "Politics Archives".
    if (isStub(agg.title) || agg.title === agg.outlet || agg.title.endsWith(' Archives')) return null;
    return { title: truncate(agg.title, 500), link, publishedAt, lead: '', bodyText: '', outlet: agg.outlet };
  }
  let summaryText = htmlToText(raw.summary);
  const contentText = htmlToText(raw.content);
  if (!title) {
    // A post on a social network: its text is all there is, and the opening makes the headline.
    summaryText = postText(summaryText || contentText);
    title = isStub(summaryText) ? '' : opening(summaryText);
  }
  if (!title) return null;
  return {
    title: truncate(title, 500),
    link,
    publishedAt,
    lead: truncate(withoutTitle(summaryText, title) || withoutTitle(contentText, title), LEAD_CHARS),
    bodyText: truncate(contentText || summaryText, BODY_CHARS),
    outlet: null,
  };
}

function stripDoctype(xml: string): string {
  // Internal DTD subsets enable entity-expansion attacks and are never needed for feeds.
  return xml.replace(/<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/gi, '');
}

/** Parse RSS 2.0 (and 0.9x), Atom 1.0 or RSS 1.0 (RDF). `feedUrl` resolves relative links. */
export function parseFeed(xml: string, feedUrl?: string, now: Date = new Date()): ParsedFeed {
  let doc: Node;
  try {
    doc = parser.parse(stripDoctype(xml)) as Node;
  } catch (err) {
    throw new FeedParseError(`invalid XML: ${(err as Error).message}`);
  }

  const rss = doc.rss as Node | undefined;
  const atom = doc.feed as Node | undefined;
  const rdf = doc.RDF as Node | undefined;

  if (rss && typeof rss === 'object') {
    const ch = (Array.isArray(rss.channel) ? rss.channel[0] : rss.channel) as Node | undefined;
    if (!ch) throw new FeedParseError('rss without channel');
    const items = ((ch.item as Node[] | undefined) ?? []).slice(0, MAX_ITEMS);
    return {
      format: 'rss2',
      title: htmlToText(first(ch.title)),
      lang: first(ch.language) || null,
      items: items
        .map((it) =>
          makeItem(
            {
              title: first(it.title),
              link: first(it.origLink) || pickLinkHref(it.link) || guidLink(it.guid),
              date: first(it.pubDate, it.date, it.published, it.updated),
              summary: first(it.description, it.summary),
              content: first(it.encoded, it.content),
              source: first(it.source),
            },
            feedUrl,
            now,
          ),
        )
        .filter((x): x is ParsedItem => x !== null),
    };
  }

  if (atom && typeof atom === 'object') {
    const base = absolute(txt(atom['@_base']), feedUrl) ?? feedUrl;
    const entries = ((atom.entry as Node[] | undefined) ?? []).slice(0, MAX_ITEMS);
    return {
      format: 'atom',
      title: htmlToText(first(atom.title)),
      lang: txt(atom['@_lang']) || null,
      items: entries
        .map((e) => {
          const eBase = absolute(txt(e['@_base']), base) ?? base;
          return makeItem(
            {
              title: first(e.title),
              link: first(e.origLink) || pickLinkHref(e.link) || guidLink(e.id),
              date: first(e.published, e.issued, e.updated, e.modified, e.date),
              summary: first(e.summary),
              content: first(e.content, e.encoded),
            },
            eBase,
            now,
          );
        })
        .filter((x): x is ParsedItem => x !== null),
    };
  }

  if (rdf && typeof rdf === 'object') {
    const ch = (Array.isArray(rdf.channel) ? rdf.channel[0] : rdf.channel) as Node | undefined;
    const items = ((rdf.item as Node[] | undefined) ?? []).slice(0, MAX_ITEMS);
    return {
      format: 'rdf',
      title: htmlToText(first(ch?.title)),
      lang: first(ch?.language) || null,
      items: items
        .map((it) =>
          makeItem(
            {
              title: first(it.title),
              link: first(it.link) || txt(it['@_about']),
              date: first(it.date, it.pubDate, it.issued, it.modified),
              summary: first(it.description),
              content: first(it.encoded),
            },
            feedUrl,
            now,
          ),
        )
        .filter((x): x is ParsedItem => x !== null),
    };
  }

  throw new FeedParseError('not an RSS, Atom or RDF document');
}
