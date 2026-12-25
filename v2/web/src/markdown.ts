// A report as a Markdown file. The page makes it, also for the reports it keeps without an account.
import type { Report } from './types';

/** Text from feeds and the model goes into Markdown as text, not as markup. */
const plain = (s: string) => s.replace(/[\\`*_[\]<>#|]/g, '\\$&');
const md = (s: string) => plain(s).replace(/\s+/g, ' ');
const link = (url: string): string => {
  const u = URL.parse(url);
  return u && /^https?:$/.test(u.protocol) ? u.href.replace(/\(/g, '%28').replace(/\)/g, '%29') : '';
};

/** Citations become numbered footnotes, with every source linked. */
export function reportMarkdown(r: Report): string {
  const n = new Map(r.events.map((e, i) => [e.id, i + 1]));
  const text = plain(r.text).replace(/\\\[(\d+)\\\]/g, (_, id: string) => (n.has(Number(id)) ? `[^${n.get(Number(id))}]` : ''));
  const notes = r.events.map((e, i) => {
    const sources = e.sources.map((s) => `[${md(s.source)}](${link(s.url)})${s.published_at ? `, ${s.published_at.slice(0, 16).replace('T', ' ')} UTC` : ''}`).join('; ');
    return `[^${i + 1}]: ${md(e.title)}. ${sources}`;
  });
  return `# ${md(r.title)}\n\n${r.created_at.slice(0, 16).replace('T', ' ')} UTC · mapr.stbrn.studio\n\n**${md(r.question)}**\n\n${text}\n\n${notes.join('\n')}\n`;
}
