// Files made from what is on screen: tables, map data, documents.
import type { DeskEvent, Report } from '../types';
import { isoDay, plural } from './format';
import { countryName, place } from './geo';
import { SEVERITIES } from './query';

export function download(name: string, type: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const fileName = (title: string, ext: string) =>
  `mapr-${title.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'events'}-${isoDay(Date.now())}.${ext}`;

const cell = (v: unknown) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`; // a headline must not run as a spreadsheet formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(events: DeskEvent[]): string {
  const head = ['id', 'title', 'severity', 'category', 'place', 'country', 'lat', 'lon', 'first_seen', 'last_seen', 'sources', 'reports', 'link'];
  const rows = events.map((e) => {
    const p = place(e);
    return [e.id, e.title, SEVERITIES[e.severity ?? 0], e.category, e.place, countryName(p.country), p.point?.[1], p.point?.[0], e.first_seen, e.last_seen, e.source_count, e.article_count, `${location.origin}/e/${e.id}`];
  });
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
}

export function toGeoJson(events: DeskEvent[]): string {
  return JSON.stringify({
    type: 'FeatureCollection',
    features: events.map((e) => {
      const p = place(e);
      return {
        type: 'Feature',
        id: e.id,
        geometry: p.point ? { type: 'Point', coordinates: p.point } : null,
        properties: {
          title: e.title, severity: SEVERITIES[e.severity ?? 0], category: e.category, place: e.place, country: p.country,
          first_seen: e.first_seen, last_seen: e.last_seen, sources: e.source_count, reports: e.article_count, url: `${location.origin}/e/${e.id}`,
        },
      };
    }),
  });
}

export function toMarkdown(r: Report): string {
  const order = r.events.map((e) => e.id);
  const text = r.text.replace(/\[(\d+)\]/g, (_, id: string) => {
    const n = order.indexOf(Number(id)) + 1;
    return n ? `[${n}]` : '';
  });
  const events = r.events.map((e, i) => {
    const where = [e.place, countryName(e.country)].filter((x, k, all) => x && all.indexOf(x) === k).join(', ');
    const src = e.sources.map((s) => `   - [${s.source}](${s.url})${s.title ? `: ${s.title}` : ''}`).join('\n');
    return `${i + 1}. **${e.title}** (${[where, SEVERITIES[e.severity ?? 0], plural(e.source_count, 'source'), e.last_seen.slice(0, 16).replace('T', ' ')].filter(Boolean).join(', ')} UTC)${src ? `\n${src}` : ''}`;
  });
  return `# ${r.title}\n\n${r.created_at.slice(0, 10)}\n\n${text}\n\n## Events\n\n${events.join('\n')}\n`;
}
