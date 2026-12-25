import { createHash } from 'node:crypto';
import { withTx, type Db } from '../db.js';
import type { ParsedItem } from '../feeds/parse.js';
import { canonicalUrl } from '../url/canonical.js';

/** Older items are not news any more; feeds list them for weeks. */
export const MAX_ITEM_AGE_HOURS = 48;

export interface StoreOptions {
  preferHttps: boolean;
  lang: string | null;
  /** First look at this feed: its undated items may be of any age, so they are only remembered. */
  firstLook: boolean;
}

const hash64 = (s: string) => createHash('sha256').update(s).digest().readBigInt64BE(0);

/** Insert what is new in one feed. Exact dedup is the canonical URL (articles.url is UNIQUE). Returns how many were. */
export async function storeItems(
  db: Db,
  source: { id: number; name: string },
  items: ParsedItem[],
  opts: StoreOptions,
  now = Date.now(),
): Promise<number> {
  const byUrl = new Map<string, ParsedItem>();
  for (const it of items) {
    if (it.publishedAt && now - it.publishedAt.getTime() > MAX_ITEM_AGE_HOURS * 3_600_000) continue;
    const url = canonicalUrl(it.link, { preferHttps: opts.preferHttps });
    if (url && !byUrl.has(url)) byUrl.set(url, it);
  }
  if (byUrl.size === 0) return 0;

  return withTx(db, async (tx) => {
    // Undated items are new only the first time their URL is seen, also after the article row expired.
    const undated = new Map([...byUrl].filter(([, it]) => !it.publishedAt).map(([url]) => [hash64(url).toString(), url]));
    if (undated.size) {
      const seen = await tx.query<{ url_hash: string; fresh: boolean }>(
        `INSERT INTO undated_seen (url_hash) SELECT unnest($1::bigint[])
         ON CONFLICT (url_hash) DO UPDATE SET seen_on = current_date
         RETURNING url_hash, (xmax = 0) AS fresh`,
        [[...undated.keys()]],
      );
      for (const r of seen.rows) if (!r.fresh || opts.firstLook) byUrl.delete(undated.get(r.url_hash)!);
    }
    const rows = [...byUrl].map(([url, it]) => ({
      url,
      title: it.title,
      lead: it.lead || null,
      body_text: it.bodyText || null,
      published_at: it.publishedAt,
      outlet: it.outlet ?? source.name,
    }));
    const r = await tx.query(
      `INSERT INTO articles (source_id, lang, url, title, lead, body_text, published_at, outlet)
       SELECT $1, $2, x.url, x.title, x.lead, x.body_text, x.published_at, x.outlet
       FROM jsonb_to_recordset($3::jsonb) AS x(url text, title text, lead text, body_text text, published_at timestamptz, outlet text)
       ON CONFLICT (url) DO NOTHING`,
      [source.id, opts.lang?.slice(0, 35) ?? null, JSON.stringify(rows)],
    );
    return r.rowCount ?? 0;
  });
}
