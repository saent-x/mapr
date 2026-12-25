// pnpm seed: make the sources table match sources.json. The url identifies a feed; its polling state
// (conditional GET, failures, pace) survives, and feeds no longer in the file are switched off.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createPool, withTx, type Db } from './db.js';
import { log } from './log.js';

export interface SourceSpec {
  name: string;
  url: string;
  kind: 'rss' | 'gdelt';
  region?: string | null;
  category?: string | null;
}

export function validateSources(raw: unknown): SourceSpec[] {
  if (!Array.isArray(raw)) throw new Error('sources file must be a JSON array');
  const seen = new Set<string>();
  return raw.map((s, i) => {
    const r = s as Record<string, unknown>;
    if (typeof r.name !== 'string' || !r.name.trim()) throw new Error(`source ${i}: name missing`);
    if (typeof r.url !== 'string' || !r.url.trim()) throw new Error(`source ${i}: url missing`);
    if (r.kind !== 'rss' && r.kind !== 'gdelt') throw new Error(`source ${i}: kind must be rss or gdelt`);
    if (r.kind === 'rss' && !/^https?:\/\//i.test(r.url)) throw new Error(`source ${i}: rss url must be http(s)`);
    if (seen.has(r.url)) throw new Error(`source ${i}: duplicate url ${r.url}`);
    seen.add(r.url);
    return {
      name: r.name.trim(),
      url: r.url.trim(),
      kind: r.kind,
      region: typeof r.region === 'string' ? r.region : null,
      category: typeof r.category === 'string' ? r.category : null,
    };
  });
}

export async function seedSources(db: Db, specs: SourceSpec[]): Promise<{ inserted: number; updated: number; retired: number }> {
  return withTx(db, async (tx) => {
    const r = await tx.query<{ inserted: boolean }>(
      `INSERT INTO sources (name, url, kind, region, category)
       SELECT name, url, kind, region, category
       FROM jsonb_to_recordset($1::jsonb) AS x(name text, url text, kind text, region text, category text)
       ON CONFLICT (url) DO UPDATE SET
         name = EXCLUDED.name, kind = EXCLUDED.kind, region = EXCLUDED.region, category = EXCLUDED.category, enabled = true
       RETURNING (xmax = 0) AS inserted`,
      [JSON.stringify(specs)],
    );
    const inserted = r.rows.filter((x) => x.inserted).length;
    // A feed that left the file stays, switched off, for as long as reports point at it.
    const urls = [specs.map((s) => s.url)];
    await tx.query(
      `DELETE FROM sources s WHERE s.url <> ALL ($1)
         AND NOT EXISTS (SELECT 1 FROM event_sources WHERE source_id = s.id)
         AND NOT EXISTS (SELECT 1 FROM articles WHERE source_id = s.id)`,
      urls,
    );
    const off = await tx.query('UPDATE sources SET enabled = false WHERE enabled AND url <> ALL ($1)', urls);
    return { inserted, updated: r.rows.length - inserted, retired: off.rowCount ?? 0 };
  });
}

async function main() {
  const cfg = loadConfig();
  const file = process.argv[2] ?? cfg.sourcesFile;
  const specs = validateSources(JSON.parse(readFileSync(file, 'utf8')));
  const db = createPool(cfg.databaseUrl, 2);
  try {
    const r = await seedSources(db, specs);
    log.info('sources seeded', { file, total: specs.length, ...r });
  } finally {
    await db.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    log.error('seed failed', { err });
    process.exit(1);
  });
}
