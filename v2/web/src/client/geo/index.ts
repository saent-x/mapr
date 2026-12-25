// Countries, cities and regions: the table behind the map, the question parser and event placement.
import type { DeskEvent } from '../../types';
import table from './countries.json';

export interface Country {
  a2: string;
  /** ISO numeric code, as the basemap files key it; a name where there is no code. */
  id: string;
  name: string;
  continent: string;
  subregion: string;
  /** Label point [lon, lat]. */
  at: [number, number];
  rank: number;
}

export const list = table as unknown as Country[];
export const countries = new Map(list.map((c) => [c.a2, c]));
export const countryName = (a2: string | null | undefined) => (a2 ? countries.get(a2.toUpperCase())?.name ?? '' : '');

export interface Place {
  name: string;
  at: [number, number];
  a2: string;
  /** 0 is a world city, 10 a town. */
  rank: number;
  capital: boolean;
}

let places: Place[] = [];
let placeByName = new Map<string, Place>();

/** Cities load after the page is up: the map and the parser work without them until then. */
export async function loadPlaces(): Promise<Place[]> {
  const res = await fetch('/geo/places.json');
  if (!res.ok) throw new Error(`places ${res.status}`);
  return setPlaces((await res.json()) as Array<[string, number, number, string, number, 0 | 1]>);
}
export function setPlaces(rows: Array<[string, number, number, string, number, 0 | 1]>): Place[] {
  places = rows.map(([name, x, y, a2, rank, cap]) => ({ name, at: [x, y], a2, rank, capital: cap === 1 }));
  placeByName = new Map();
  // the file is sorted largest first, so London is the one in England
  for (const p of places) {
    const k = fold(p.name);
    if (!placeByName.has(k)) placeByName.set(k, p);
  }
  return places;
}

/** Lower case without accents, so "Bogota" finds "Bogotá". */
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Everyday words that are also towns. */
const NOT_PLACES = new Set([
  ...list.map((c) => fold(c.name)), // the country wins over a town of the same name
  'of', 'most', 'nice', 'reading', 'mobile', 'bath', 'split', 'police', 'march', 'orange', 'same', 'man', 'male', 'bar', 'van', 'time', 'liberal', 'victoria', 'independence', 'salt', 'hit', 'batman', 'aid', 'buy', 'date', 'progress', 'riot', 'union', 'columbia', 'san', 'university', 'enterprise', 'phoenix', 'mission', 'surprise', 'young', 'normal', 'deal', 'eagle', 'sandy', 'temple', 'fort', 'springs', 'moss', 'best', 'mines', 'roads', 'gap', 'hope']);

/** The longest city name in a text, up to four words, and the text without it. */
export function takePlace(text: string): { place: Place; raw: string; rest: string } | null {
  if (!placeByName.size) return null;
  const words = [...text.matchAll(/[\p{L}\p{M}'’.-]+/gu)];
  for (let n = 4; n >= 1; n--)
    for (let i = 0; i + n <= words.length; i++) {
      const from = words[i]!.index;
      const last = words[i + n - 1]!;
      const to = last.index + last[0].length;
      const raw = text.slice(from, to);
      const key = fold(raw);
      const hit = placeByName.get(key);
      if (hit && key.length > 2 && !NOT_PLACES.has(key)) return { place: hit, raw, rest: `${text.slice(0, from)} ${text.slice(to)}` };
    }
  return null;
}

/** Other names a country goes by. All-caps ones match only in capitals, so "us" the pronoun never counts. */
const ALIASES: Record<string, string[]> = {
  US: ['united states of america', 'U.S.', 'US', 'USA', 'washington', 'white house', 'pentagon'],
  GB: ['britain', 'great britain', 'UK', 'U.K.', 'london', 'england', 'scotland', 'wales', 'northern ireland'],
  RU: ['moscow', 'kremlin'],
  UA: ['kyiv', 'kharkiv', 'odesa', 'donbas', 'donetsk', 'crimea'],
  PS: ['gaza', 'west bank', 'rafah'],
  IL: ['israeli', 'jerusalem', 'tel aviv'],
  CN: ['beijing', 'chinese', 'xinjiang', 'tibet'],
  TW: ['taipei'],
  KR: ['seoul'],
  KP: ['pyongyang', 'DPRK'],
  CD: ['dr congo', 'DRC', 'democratic republic of the congo', 'goma', 'kinshasa'],
  CG: ['republic of the congo', 'brazzaville'],
  CI: ["côte d'ivoire", "cote d'ivoire"],
  AE: ['UAE', 'emirates', 'dubai', 'abu dhabi'],
  SA: ['riyadh'],
  SY: ['damascus'],
  IR: ['tehran'],
  MM: ['burma'],
  CZ: ['czech republic', 'czech', 'prague'],
  BA: ['bosnia', 'sarajevo'],
  XK: ['pristina'],
  VA: ['vatican'],
  SS: ['juba'],
  SD: ['khartoum', 'darfur', 'el fasher'],
  YE: ['houthi', 'houthis', 'sanaa'],
  LB: ['beirut', 'hezbollah'],
  TR: ['türkiye', 'turkiye', 'ankara', 'istanbul'],
  SZ: ['swaziland'],
  CV: ['cabo verde'],
  NL: ['holland'],
  TL: ['east timor'],
};

/** "Russian", "Chilean": a country in a question, but in a headline often only who acted. */
const DEMONYMS: Record<string, string[]> = {
  AF: ['afghan'], AL: ['albanian'], DZ: ['algerian'], AR: ['argentine', 'argentinian'], AM: ['armenian'], AU: ['australian'], AT: ['austrian'],
  AZ: ['azerbaijani', 'azeri'], BD: ['bangladeshi'], BY: ['belarusian'], BE: ['belgian'], BO: ['bolivian'], BR: ['brazilian'], BG: ['bulgarian'],
  KH: ['cambodian'], CM: ['cameroonian'], CA: ['canadian'], TD: ['chadian'], CL: ['chilean'], CO: ['colombian'], CU: ['cuban'], HR: ['croatian'],
  DK: ['danish'], EC: ['ecuadorian'], EG: ['egyptian'], EE: ['estonian'], ER: ['eritrean'], ET: ['ethiopian'], FI: ['finnish'], FR: ['french'],
  GE: ['georgian'], DE: ['german'], GH: ['ghanaian'], GR: ['greek'], HT: ['haitian'], HU: ['hungarian'], IN: ['indian'], ID: ['indonesian'],
  IR: ['iranian'], IQ: ['iraqi'], IE: ['irish'], IT: ['italian'], JP: ['japanese'], JO: ['jordanian'], KZ: ['kazakh'], KE: ['kenyan'],
  KG: ['kyrgyz'], LV: ['latvian'], LB: ['lebanese'], LY: ['libyan'], LT: ['lithuanian'], MY: ['malaysian'], ML: ['malian'], MX: ['mexican'],
  MD: ['moldovan'], MA: ['moroccan'], NP: ['nepali', 'nepalese'], NL: ['dutch'], NZ: ['kiwi'], NG: ['nigerian'], NO: ['norwegian'], PK: ['pakistani'],
  PS: ['palestinian'], PE: ['peruvian'], PH: ['filipino', 'philippine'], PL: ['polish'], PT: ['portuguese'], RO: ['romanian'], RU: ['russian'],
  SA: ['saudi'], SN: ['senegalese'], RS: ['serbian'], SK: ['slovak'], SI: ['slovenian'], SO: ['somali'], ZA: ['south african'], ES: ['spanish'],
  LK: ['sri lankan'], SD: ['sudanese'], SE: ['swedish'], CH: ['swiss'], SY: ['syrian'], TW: ['taiwanese'], TZ: ['tanzanian'], TH: ['thai'],
  TN: ['tunisian'], TR: ['turkish'], UG: ['ugandan'], UA: ['ukrainian'], GB: ['british', 'english', 'scottish', 'welsh'], US: ['american'],
  UY: ['uruguayan'], UZ: ['uzbek'], VE: ['venezuelan'], VN: ['vietnamese'], YE: ['yemeni'], ZW: ['zimbabwean'],
};

type Matcher = [RegExp, string];
const plain = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function matcher(names: Array<[string, string]>): Matcher[] {
  return names
    .sort((a, b) => b[0].length - a[0].length) // "south sudan" before "sudan"
    .map(([n, a2]) => [new RegExp(`(?<![\\p{L}\\p{M}])${plain(n)}(?![\\p{L}\\p{M}])`, n === n.toUpperCase() ? 'u' : 'iu'), a2]);
}
const pairs = (t: Record<string, string[]>) => Object.entries(t).flatMap(([a2, names]) => names.map((n): [string, string] => [n, a2]));
let byName: Matcher[] | null = null;
let byPeople: Matcher[] | null = null;

export interface CountryHit {
  a2: string;
  raw: string;
  rest: string;
}
function take(text: string, all: Matcher[]): CountryHit | null {
  for (const [re, a2] of all) {
    const m = re.exec(text);
    if (m) return { a2, raw: m[0], rest: `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}` };
  }
  return null;
}

/** A country a text names, longest name first, and the text without it. */
export function takeCountry(text: string): CountryHit | null {
  byName ??= matcher([...list.map((c): [string, string] => [c.name.toLowerCase(), c.a2]), ...pairs(ALIASES)]);
  return take(text, byName);
}
export function takePeople(text: string): CountryHit | null {
  byPeople ??= matcher(pairs(DEMONYMS));
  return take(text, byPeople);
}
export const countryInText = (text: string): string | null => takeCountry(text)?.a2 ?? null;

export interface Placed {
  /** Exact point, when the event names a real place. */
  point: [number, number] | null;
  country: string | null;
}

const cache = new WeakMap<DeskEvent, Placed>();

/** Where the map puts an event: its own point, else its country, else one its title names. */
export function place(e: DeskEvent): Placed {
  let p = cache.get(e);
  if (!p) cache.set(e, (p = locate(e)));
  return p;
}

function locate(e: DeskEvent): Placed {
  // country- and outlet-level coordinates are only a centroid: the map shows the country instead
  const exact = e.geo_precision !== 'country' && e.geo_precision !== 'source';
  const point: [number, number] | null = exact && e.lat !== null && e.lon !== null ? [e.lon, e.lat] : null;
  const code = e.country?.toUpperCase();
  if (code && countries.has(code)) return { point, country: code };
  const named = countryInText(`${e.country ?? ''} ${e.place ?? ''} ${e.title}`);
  if (named) return { point, country: named };
  const only = e.regions.map((r) => r.toUpperCase()).filter((r) => countries.has(r));
  return { point, country: only.length === 1 ? only[0]! : null };
}

/** "Taiz, Yemen", or as much of it as is known. */
export function placeName(e: DeskEvent): string {
  const c = countryName(place(e).country);
  const p = e.place && e.place !== c && e.geo_precision !== 'source' && e.geo_precision !== 'country' ? e.place : '';
  return [p, c].filter(Boolean).join(', ') || e.place || '';
}

const sub = (...names: string[]) => (c: Country) => names.includes(c.subregion);
const codes = (s: string) => {
  const set = new Set(s.split(' '));
  return (c: Country) => set.has(c.a2);
};

/** Region words a question may use. */
export const REGIONS: Record<string, (c: Country) => boolean> = {
  europe: (c) => c.continent === 'Europe',
  'european union': codes('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'),
  africa: (c) => c.continent === 'Africa',
  asia: (c) => c.continent === 'Asia',
  oceania: (c) => c.continent === 'Oceania',
  pacific: (c) => c.continent === 'Oceania',
  americas: (c) => c.continent === 'North America' || c.continent === 'South America',
  'latin america': (c) => c.continent === 'South America' || c.subregion === 'Central America' || c.subregion === 'Caribbean',
  'south america': (c) => c.continent === 'South America',
  'north america': (c) => c.subregion === 'Northern America' || c.a2 === 'MX',
  'central america': sub('Central America'),
  caribbean: sub('Caribbean'),
  'middle east': (c) => (c.subregion === 'Western Asia' && !['AM', 'AZ', 'GE', 'CY', 'CYN'].includes(c.a2)) || ['EG', 'IR'].includes(c.a2),
  'persian gulf': codes('AE BH IQ IR KW OM QA SA'),
  gulf: codes('AE BH KW OM QA SA'),
  levant: codes('IL JO LB PS SY'),
  caucasus: codes('AM AZ GE'),
  balkans: codes('AL BA BG GR HR ME MK RO RS SI XK'),
  baltics: codes('EE LV LT'),
  scandinavia: codes('DK NO SE'),
  nordics: codes('DK FI IS NO SE'),
  'eastern europe': sub('Eastern Europe'),
  'western europe': sub('Western Europe'),
  'southern europe': sub('Southern Europe'),
  'northern europe': sub('Northern Europe'),
  sahel: codes('BF ML MR NE NG SD SN TD'),
  'horn of africa': codes('DJ ER ET SO SOL'),
  'north africa': sub('Northern Africa'),
  'west africa': sub('Western Africa'),
  'east africa': sub('Eastern Africa'),
  'central africa': sub('Middle Africa'),
  'southern africa': (c) => c.subregion === 'Southern Africa' || ['AO', 'MZ', 'ZM', 'ZW', 'MW'].includes(c.a2),
  'central asia': sub('Central Asia'),
  'south asia': (c) => c.subregion === 'Southern Asia' && c.a2 !== 'IR',
  'southeast asia': sub('South-Eastern Asia'),
  'south east asia': sub('South-Eastern Asia'),
  'east asia': sub('Eastern Asia'),
};
