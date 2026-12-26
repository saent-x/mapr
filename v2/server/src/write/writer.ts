// The desk's editor: a small open model (Gemma 4, llama.cpp server) on our own machine reads what the
// outlets filed about an event and writes one English headline, a short summary, who was involved and
// where it happened. Its output is checked against the reports: a figure or a name that no report
// contains is dropped, since a small model sometimes adds one.

export interface Report {
  outlet: string;
  region: string | null;
  publishedAt: Date | null;
  title: string;
  text: string | null;
}

export interface Written {
  /** Null when no headline survived the checks: the outlets' own stays. */
  headline: string | null;
  summary: string | null;
  place: string | null;
  country: string | null;
  people: string[];
  orgs: string[];
}

export interface Writer {
  write(reports: Report[], signal?: AbortSignal): Promise<Written>;
}

const SYSTEM = `You are an editor on a world news desk. You get the reports several outlets filed about one event, in any language. Write in plain English, only from what the reports say.
headline: one factual headline in sentence case, at most 14 words, naming the country or place when it is not obvious. No outlet names.
summary: 1 to 3 short sentences: what happened, where, when, who, how many. Attribute claims, denials and opinions to whoever made them, and to nobody else. "X rejected the claims; they are not independently verified" becomes "X rejected the claims, which are not independently verified", never "X said the claims are not verified". Do not repeat yourself or pad: if the reports hold no more than the headline, write one sentence.
place: the most specific town, region or sea where it happened, one name, as English maps spell it, with its state for a town in the United States, Canada, India, Brazil, Mexico or Nigeria ("Springfield, Illinois"); null if the reports name none. A reporter's name or an outlet is not a place.
country: the country where it happened, in English; null if it is not about one country.
people: full names of the individuals the event is about, at most 4. Never reporters, titles without a name, or groups.
organisations: the government bodies, armed groups, companies or parties involved, by their English name, at most 4.`;

const text = (maxLength: number) => ({ type: 'string', maxLength });
const nullable = (maxLength: number) => ({ anyOf: [text(maxLength), { type: 'null' }] });
const names = { type: 'array', items: text(80), maxItems: 4 };
const SCHEMA = {
  type: 'object',
  properties: {
    headline: text(160),
    summary: text(600),
    place: nullable(80),
    country: nullable(60),
    people: names,
    organisations: names,
  },
  required: ['headline', 'summary', 'place', 'country', 'people', 'organisations'],
  additionalProperties: false,
};

const REPORT_CHARS = 700;

export function reportsText(reports: Report[]): string {
  return reports
    .map((r) => {
      const head = [r.outlet, r.region, r.publishedAt?.toISOString().slice(0, 10)].filter(Boolean).join(', ');
      return `[${head}] ${r.title}\n${Array.from(r.text ?? '').slice(0, REPORT_CHARS).join('')}`.trim();
    })
    .join('\n\n');
}

/** Lowercase, without accents, and with every script's digits as 0-9. */
function fold(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[٠-٩۰-۹०-९০-৯]/g, (d) => {
      const c = d.codePointAt(0)!;
      return String((c >= 0x900 ? c - 6 : c) & 15); // Devanagari and Bengali digits start at x6, Arabic ones at x0
    })
    .toLowerCase();
}

/** Figures without separators: "4,000", "4.000" and "4 000" are the same figure. */
function figures(folded: string): string[] {
  return (folded.match(/\d(?:[\d.,]|[\s](?=\d{3}\b))*/g) ?? []).map((n) => n.replace(/\D/g, ''));
}

const SENTENCE = /(?<=[.!?]["”’)]?)\s+(?=["“‘(]?[\p{Lu}\d])/u;

/** Keep only what the reports bear out. */
export function check(raw: Record<string, unknown>, reports: Report[]): Written {
  const source = fold(reportsText(reports));
  // Without trailing zeros: "12.5 million" may be 12,500,000 in a report, and the other way round.
  const digits = (n: string) => n.replace(/0+$/, '');
  const known = new Set(figures(source).map(digits));
  // One digit may be written out in the report ("three dead").
  const borneOut = (n: string) => n.length === 1 || known.has(digits(n));
  const grounded = (s: string) => figures(fold(s)).every(borneOut);
  // A name written in another script cannot be compared letter by letter.
  const latin = !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(source);
  const outlets = new Set(reports.map((r) => fold(r.outlet)));

  const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const optional = (v: unknown) => (/^(null|none|unknown|n\/a)?$/i.test(str(v)) ? null : str(v));
  const list = (v: unknown, isPerson: boolean) => {
    const out = new Map<string, string>();
    for (const name of Array.isArray(v) ? v.map(str) : []) {
      const key = fold(name);
      if (key.length < 2 || outlets.has(key) || out.has(key)) continue;
      // Organisations are translated ("Ministry of Health"); people keep their surname.
      if (isPerson && (!key.includes(' ') || (latin && !source.includes(key.split(' ').at(-1)!)))) continue;
      out.set(key, name);
    }
    return [...out.values()];
  };

  const headline = str(raw.headline).replace(/\.$/, '');
  const summary = str(raw.summary).split(SENTENCE).filter(grounded).join(' ');
  const people = list(raw.people, true);
  const personKeys = new Set(people.map(fold));
  return {
    headline: headline.length >= 10 && grounded(headline) ? headline : null,
    summary: summary || null,
    place: optional(raw.place),
    country: optional(raw.country),
    people,
    orgs: list(raw.organisations, false).filter((o) => !personKeys.has(fold(o))),
  };
}

export class LlamaWriter implements Writer {
  private readonly endpoint: string;
  constructor(
    url: string,
    private readonly timeoutMs = 240_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.endpoint = url.replace(/\/+$/, '') + '/v1/chat/completions';
  }

  async write(reports: Report[], signal?: AbortSignal): Promise<Written> {
    const first = check(await this.ask(reports, 0.1, signal), reports);
    if (first.headline && first.summary) return first;
    const second = check(await this.ask(reports, 0.7, signal), reports);
    return { ...second, headline: second.headline ?? first.headline, summary: second.summary ?? first.summary };
  }

  private async ask(reports: Report[], temperature: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const t = AbortSignal.timeout(this.timeoutMs);
    const res = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: reportsText(reports) },
        ],
        temperature,
        max_tokens: 500,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_schema', json_schema: { name: 'event', strict: true, schema: SCHEMA } },
      }),
      signal: signal ? AbortSignal.any([signal, t]) : t,
    });
    if (!res.ok) throw new Error(`writer HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }> };
    const content = body.choices?.[0]?.message?.content ?? '';
    try {
      return JSON.parse(content);
    } catch {
      throw new Error(`writer answer is not JSON (${body.choices?.[0]?.finish_reason}): ${content.slice(0, 200)}`);
    }
  }
}
