// What a typed question means for the map. Deterministic, no model: the map reacts at once and
// the same words always give the same view.
import type { DeskEvent } from '../types';
import { countries, countryName, fold, place, REGIONS, takeCountry, takePeople, takePlace, type Place } from './geo';

export type PartKind = 'category' | 'severity' | 'time' | 'country' | 'region' | 'place';
/** One thing understood, with the words it came from, so it can be taken back out. */
export interface Part {
  kind: PartKind;
  label: string;
  raw: string;
}

export interface Query {
  text: string;
  categories: Set<string>;
  minSeverity: number;
  /** Look-back in hours from now, or null for the desk's own window. */
  hours: number | null;
  countries: Set<string>;
  region: string | null;
  place: Place | null;
  /** What is left: matched against titles, and searched by meaning on the server. */
  words: string[];
  parts: Part[];
  /** Reads as a question to answer, not only a place or topic to show. */
  question: boolean;
}

export const CATEGORIES = ['conflict', 'unrest', 'political', 'economic', 'cyber', 'weather', 'health', 'maritime', 'seismic', 'other'] as const;
export const SEVERITIES = ['Unrated', 'Low', 'Elevated', 'High', 'Critical'] as const;
export const MAX_HOURS = 30 * 24;

/** Longer phrases first: "strike action" is unrest, "air strike" is conflict. */
const CATEGORY_WORDS: Array<[string, string]> = (
  [
    ['conflict', 'armed clashes|armed attacks?|air ?strikes?|drone strikes?|missile strikes?|conflicts?|clash(?:es)?|fighting|attacks?|wars?|strikes?|military|shelling|ambush(?:es)?|bombings?|offensive|battles?'],
    ['unrest', 'strike action|labou?r strikes?|general strikes?|unrest|protests?|protesters?|riots?|demonstrations?|marches'],
    ['political', 'political|politics|elections?|government|votes?|parliament|diplomacy|diplomatic'],
    ['economic', 'economic|economy|markets?|inflation|trade|sanctions|tariffs?'],
    ['cyber', 'cyber ?attacks?|cyber|hacks?|hacking|data breach(?:es)?|breach(?:es)?|ransomware|outages?'],
    ['weather', 'extreme weather|weather|storms?|floods?|flooding|hurricanes?|typhoons?|cyclones?|heat ?waves?|wildfires?|droughts?|landslides?'],
    ['health', 'health|outbreaks?|diseases?|epidemics?|pandemic|virus|cholera|ebola|measles'],
    ['maritime', 'maritime|shipping|ships?|vessels?|navy|naval|piracy'],
    ['seismic', 'seismic|earthquakes?|quakes?|tsunamis?|volcanoe?s?|eruptions?'],
  ] as Array<[string, string]>
)
  .flatMap(([c, words]) => words.split('|').map((w): [string, string] => [c, w]))
  .sort((a, b) => b[1].length - a[1].length);

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, twelve: 12, few: 3, couple: 2 };
const UNIT_HOURS: Record<string, number> = { h: 1, hour: 1, d: 24, day: 24, w: 168, week: 168, month: 720 };

const STOP = new Set(
  "the a an in on at of for and or to by across around near over about into show me us give tell list find see what whats what's who whom whose why how when where which is are was were be been has have had do does did will would could should can may might happening happened happens happen going events event news latest recent recently new update updates all any some with from this that these those there it its now only just please status situation currently right between any more most much many".split(' '),
);
const QUESTION = /^\s*(what|who|whom|whose|why|how|when|where|which|is|are|was|were|do|does|did|has|have|will|would|could|should|can|summari[sz]e|explain|compare|brief)\b|\?\s*$/i;

export function parseQuery(input: string): Query {
  const text = input.trim().replace(/\s+/g, ' ');
  const q: Query = { text, categories: new Set(), minSeverity: 0, hours: null, countries: new Set(), region: null, place: null, words: [], parts: [], question: QUESTION.test(text) };
  let rest = ` ${text} `;

  /** Take the first match of a pattern out of what is left. */
  const pull = (re: RegExp): RegExpExecArray | null => {
    const m = re.exec(rest);
    if (m) rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
    return m;
  };
  const add = (kind: PartKind, label: string, raw: string) => q.parts.push({ kind, label, raw: raw.trim() });

  // time
  const span = pull(/\b(?:in |over |for )?(?:the )?(?:last|past|previous)\s+(?:(\d{1,3}|one|two|three|four|five|six|seven|ten|twelve|few|couple of)\s*)?(hours?|days?|weeks?|months?|h|d|w)\b/i) ?? pull(/\b(\d{1,3})\s*(hours?|days?|weeks?|h|d|w)\b/i);
  if (span) {
    const n = span[1] ? Number(span[1]) || NUMBERS[span[1].toLowerCase().split(' ')[0]!] || 1 : 1;
    q.hours = Math.max(1, Math.min(MAX_HOURS, n * UNIT_HOURS[span[2]!.toLowerCase().replace(/s$/, '')]!));
    add('time', spanLabel(q.hours), span[0]);
  } else {
    for (const [re, h] of [
      [/\b(?:today|in the last day)\b/i, 24],
      [/\b(?:yesterday|since yesterday)\b/i, 48],
      [/\b(?:this|the) week\b/i, 168],
      [/\b(?:this|the) month\b/i, 720],
    ] as const) {
      const m = pull(re);
      if (!m) continue;
      q.hours = h;
      add('time', spanLabel(h), m[0]);
      break;
    }
  }

  // severity: the lowest level named counts, but "highly critical" is one level, not two
  const both = pull(/\bhigh(?:\s*(?:and|or|\/|,|&|to)\s*|\s+)critical(?: only)?\b/i);
  const crit = both ? null : pull(/\b(?:(?:most|highly|very)\s+)?critical(?: only)?\b/i);
  const high = both ?? pull(/\b(?:high(?:\s+severity|\s*\+)?|(?:most\s+)?severe|major|serious)(?: only)?(?![\p{L}])/iu);
  if (high || crit) {
    q.minSeverity = high ? 3 : 4;
    add('severity', q.minSeverity === 4 ? 'Critical' : 'High+', (high ?? crit)![0]);
  }

  // places: regions, then cities, then countries, then peoples when no place was named
  for (const name of Object.keys(REGIONS).sort((a, b) => b.length - a.length)) {
    const m = pull(new RegExp(`(?<![\\p{L}])(?:the )?${name.replace(/ /g, '[ -]')}(?![\\p{L}])`, 'iu'));
    if (!m) continue;
    q.region = name;
    add('region', name.replace(/\b(?!of\b)\w/g, (c) => c.toUpperCase()), m[0]);
    break;
  }
  const city = takePlace(rest);
  if (city) {
    q.place = city.place;
    rest = city.rest;
    add('place', city.place.name, city.raw);
  }
  for (let hit = takeCountry(rest); hit; hit = takeCountry(rest)) {
    rest = hit.rest;
    if (!q.countries.has(hit.a2)) add('country', countryName(hit.a2), hit.raw);
    q.countries.add(hit.a2);
  }
  if (!q.countries.size && !q.region && !q.place)
    for (let hit = takePeople(rest); hit; hit = takePeople(rest)) {
      rest = hit.rest;
      if (!q.countries.has(hit.a2)) add('country', countryName(hit.a2), hit.raw);
      q.countries.add(hit.a2);
    }

  for (const [cat, w] of CATEGORY_WORDS) {
    for (let m = pull(new RegExp(`\\b${w}\\b`, 'i')); m; m = pull(new RegExp(`\\b${w}\\b`, 'i'))) {
      if (!q.categories.has(cat)) add('category', cat[0]!.toUpperCase() + cat.slice(1), m[0]);
      q.categories.add(cat);
    }
  }

  for (const raw of rest.split(/[^\p{L}\p{M}\p{N}'’-]+/u)) {
    const w = raw.replace(/^['’-]+|['’-]+$/g, '');
    if (w && !STOP.has(w.toLowerCase()) && !/^\d+$/.test(w)) q.words.push(w);
  }
  return q;
}

export function spanLabel(hours: number): string {
  if (hours <= 48) return `${hours}h`;
  return hours >= MAX_HOURS ? '30d' : `${Math.round(hours / 24)}d`;
}

/** The question without one of its parts, tidied so it still reads. */
export function without(q: Query, part: Part): string {
  const i = q.text.toLowerCase().indexOf(part.raw.toLowerCase());
  if (i < 0) return q.text;
  return `${q.text.slice(0, i)} ${q.text.slice(i + part.raw.length)}`
    .replace(/\s+/g, ' ')
    .replace(/\b(in|on|at|of|near|from|across|around|and|or|the)\s+(?=(in|on|at|of|near|from|across|around|and|or|last|past|previous|today|yesterday|this)\b|[,?]|$)/gi, '')
    .replace(/^\s*(and|or|in|on|at|of|near|from|across|around|,)\s+|\s+(in|on|at|of|near|from|across|around|and|or|the|,)\s*$/gi, '')
    .replace(/\s+([,?])/g, '$1')
    .trim();
}

const RAD = Math.PI / 180;
function km(a: [number, number], b: [number, number]): number {
  const h = Math.sin(((b[1] - a[1]) * RAD) / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(((b[0] - a[0]) * RAD) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

/** Everything but the free words. `found` holds events the server's search matched by meaning. */
export function matches(q: Query, e: DeskEvent, now: number, found?: ReadonlySet<number>): boolean {
  if (q.minSeverity && (e.severity ?? 0) < q.minSeverity) return false;
  if (q.categories.size && !(e.category && q.categories.has(e.category))) return false;
  if (q.hours !== null && Date.parse(e.last_seen) < now - q.hours * 3_600_000) return false;
  const p = place(e);
  if (q.place) {
    const near = p.point ? km(p.point, q.place.at) <= 60 : false;
    if (!near && !fold(`${e.place ?? ''} ${e.title}`).includes(fold(q.place.name))) return false;
  } else if (q.countries.size || q.region) {
    const c = p.country ? countries.get(p.country) : undefined;
    if (!c) return false;
    if (!q.countries.has(c.a2) && !(q.region && REGIONS[q.region]!(c))) return false;
  }
  if (q.words.length && !found?.has(e.id)) {
    const hay = fold(`${e.title} ${e.summary ?? ''} ${e.place ?? ''}`);
    if (!q.words.every((w) => hay.includes(fold(w)))) return false;
  }
  return true;
}

/** Where the question points: its countries, or every country of its region. */
/** Whether a question leans on the one before it: "And in Khartoum?", "How many died there?", "Why?". */
export function followsUp(q: Query): boolean {
  if (/^(?:and|but|so|then|also|why|how so|(?:what|how) about|which of|who else|what else|anything else)\b/i.test(q.text)) return true;
  if (q.place || q.region || q.countries.size) return false;
  // "is there" and "this week" point at nothing said before
  const plain = q.text.toLowerCase().replace(/\b(?:is|are|was|were|has|have) there\b|\b(?:this|that) (?:hour|morning|afternoon|evening|day|week|weekend|month|year)\b/g, ' ');
  return /\b(?:it|its|they|them|their|he|him|his|she|her|this|that|these|those|there)\b/.test(plain);
}

/** The countries a question is about, a region written out. */
export function targets(q: Query): string[] {
  if (q.place) return [q.place.a2];
  const out = [...q.countries];
  if (q.region) for (const c of countries.values()) if (REGIONS[q.region]!(c) && !q.countries.has(c.a2)) out.push(c.a2);
  return out;
}

export interface CountryCount {
  a2: string;
  name: string;
  count: number;
  high: number;
}

export function byCountry(events: DeskEvent[]): CountryCount[] {
  const m = new Map<string, CountryCount>();
  for (const e of events) {
    const a2 = place(e).country;
    if (!a2) continue;
    const row = m.get(a2) ?? { a2, name: countryName(a2), count: 0, high: 0 };
    row.count++;
    if ((e.severity ?? 0) >= 3) row.high++;
    m.set(a2, row);
  }
  return [...m.values()].sort((a, b) => b.count - a.count || b.high - a.high || a.name.localeCompare(b.name));
}
