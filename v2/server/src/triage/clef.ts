// Triage with Clef-flash (Workers AI): is the event worth tracking, what kind of event is it, how
// severe. Clef returns calibrated probabilities, not text, so a feed cannot inject an answer, only
// nudge the probabilities. It bills input tokens only, questions included, so what is probably not
// relevant is asked that one question first, at a third of the price.

import type { Queryable } from '../db.js';
import { recordNeurons } from '../jobs/budget.js';
import type { TriageEvent, Triager, TriageResult } from './jobs.js';

export const CLEF_FLASH = '@cf/cloudflare/clef-flash';
/** Workers AI price for Clef-flash input; Clef charges no output tokens. */
export const CLEF_FLASH_NEURONS_PER_M = 3455;

export const CATEGORIES: Record<string, string> = {
  conflict: 'War, military action, terrorism',
  unrest: 'Protest, riot, coup, political violence',
  political: 'Elections, government, diplomacy, sanctions',
  seismic: 'Earthquake, tsunami, volcano',
  weather: 'Storm, flood, wildfire, drought, heat',
  health: 'Outbreak or health emergency',
  cyber: 'Cyberattack, data breach, system outage',
  maritime: 'Shipping, ports, piracy',
  economic: 'Markets, energy, trade, jobs',
  other: 'None of these',
};

export const SEVERITY_LEVELS = [
  'Low: routine or local, no casualties',
  'Elevated: notable disruption, tension or damage, few casualties',
  'High: many casualties, major disruption or clear escalation',
  'Critical: mass casualties, war-level escalation or national emergency',
];

const RELEVANT = {
  relevant: {
    type: 'noul',
    instructions:
      'Is this a news event a global risk analyst would track (security, safety, politics, economy, humanitarian)? ' +
      'No for sport, entertainment, lifestyle, opinion, adverts, routine company news.',
  },
};
const DETAILS = {
  category: { type: 'choice', instructions: 'Kind of event', criteria: CATEGORIES },
  severity: { type: 'score', instructions: 'Real-world impact', criteria: SEVERITY_LEVELS },
};

/** Above this chance of a "yes", asking everything at once costs less than asking twice. */
export const ASK_ALL_FROM = 0.6;
const MAX_EXCERPTS = 3;

/** What Clef reads: the headlines and the opening lines, each once. */
export function triageState(ev: TriageEvent): string {
  const lines = [ev.title];
  const seen = new Set(lines);
  let excerpts = 0;
  for (const s of ev.sources) {
    const parts: string[] = [];
    if (!seen.has(s.title)) parts.push(s.title);
    if (s.span && excerpts < MAX_EXCERPTS && !seen.has(s.span)) parts.push(s.span), excerpts++;
    for (const p of parts) seen.add(p);
    if (parts.length) lines.push(parts.join('. '));
  }
  lines.push(ev.sourceCount === 1 ? 'Reported by 1 outlet' : `Reported by ${ev.sourceCount} outlets`);
  return lines.join('\n');
}

interface ClefAnswers {
  relevant?: { noul?: number };
  category?: { choice?: string };
  severity?: { probabilities?: number[] | Record<string, number> };
}

const incomplete = (a: ClefAnswers) => new Error(`Clef answer is incomplete: ${JSON.stringify(a).slice(0, 300)}`);

/**
 * The highest level that is at least as likely as not to be reached. Rounding Clef's own `score` (the
 * mean over the levels) instead would need near-certainty for the top level: 4,000 dead scored 2.6 of 3.
 */
export function severityFrom(probabilities: number[]): { severity: number; conf: number } {
  let atLeast = 0;
  for (let level = probabilities.length - 1; level > 0; level--) {
    atLeast += probabilities[level]!;
    if (atLeast >= 0.5) return { severity: level + 1, conf: probabilities[level]! };
  }
  return { severity: 1, conf: probabilities[0]! };
}

export function readRelevance(a: ClefAnswers): number {
  const p = a.relevant?.noul;
  if (typeof p !== 'number' || !(p >= 0 && p <= 1)) throw incomplete(a);
  return p;
}

export function readDetails(a: ClefAnswers): Pick<TriageResult, 'category' | 'severity' | 'severityConf'> {
  const category = a.category?.choice;
  const probs = Object.values(a.severity?.probabilities ?? {});
  if (typeof category !== 'string' || !(category in CATEGORIES) || probs.length !== SEVERITY_LEVELS.length || !probs.every(Number.isFinite)) {
    throw incomplete(a);
  }
  const s = severityFrom(probs);
  return { category, severity: s.severity, severityConf: Math.min(1, s.conf) };
}

export interface ClefTriagerOptions {
  accountId: string;
  apiToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class ClefTriager implements Triager {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly q: Queryable,
    private readonly o: ClefTriagerOptions,
  ) {
    this.endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(o.accountId)}/ai/run/${CLEF_FLASH}`;
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  async triage(ev: TriageEvent): Promise<TriageResult> {
    const state = triageState(ev);
    const all = ev.pRelevant !== null && ev.pRelevant >= ASK_ALL_FROM;
    const first = await this.ask(state, all ? { ...RELEVANT, ...DETAILS } : RELEVANT);
    const p = readRelevance(first);
    if (p < 0.5) return { relevant: false, relevanceConf: 1 - p, category: null, severity: null, severityConf: null };
    return { relevant: true, relevanceConf: p, ...readDetails(all ? first : await this.ask(state, DETAILS)) };
  }

  private async ask(state: string, questions: object): Promise<ClefAnswers> {
    const res = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.apiToken}` },
      body: JSON.stringify({ model: 'clef-flash', state, questions }),
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
    });
    if (!res.ok) throw new Error(`Clef-flash HTTP ${res.status}`);
    const body = (await res.json()) as {
      success?: boolean;
      result?: { answers?: ClefAnswers; usage?: { input_tokens?: number } };
      errors?: Array<{ message?: string }>;
    };
    if (!body.success || !body.result?.answers) {
      throw new Error(`Clef-flash: ${body.errors?.map((e) => e.message).join('; ') || 'no answers'}`);
    }
    const tokens = body.result.usage?.input_tokens ?? Math.ceil((state.length + JSON.stringify(questions).length) / 3);
    await recordNeurons(this.q, (tokens / 1e6) * CLEF_FLASH_NEURONS_PER_M);
    return body.result.answers;
  }
}
