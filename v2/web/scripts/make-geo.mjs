// Rebuilds src/client/geo/countries.json and places.json from Natural Earth (public domain).
// Run by hand when the data should change: node scripts/make-geo.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = 'v5.1.2';
const RAW = `https://raw.githubusercontent.com/nvkelso/natural-earth-vector/${TAG}/geojson`;
const out = join(dirname(fileURLToPath(import.meta.url)), '../src/client/geo');

const load = async (name) => {
  const res = await fetch(`${RAW}/${name}.geojson`);
  if (!res.ok) throw new Error(`${name}: ${res.status}`);
  return (await res.json()).features;
};
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** Short names people use, where Natural Earth abbreviates or goes formal. */
const NAMES = {
  US: 'United States', CD: 'DR Congo', CG: 'Congo', RU: 'Russia', LA: 'Laos', KP: 'North Korea', KR: 'South Korea', BN: 'Brunei',
  CZ: 'Czechia', SZ: 'Eswatini', GM: 'Gambia', FK: 'Falkland Islands', TF: 'French Southern Lands', CI: 'Ivory Coast', FM: 'Micronesia',
  CV: 'Cape Verde', FO: 'Faroe Islands', MF: 'Saint Martin', BL: 'Saint Barthélemy', ST: 'São Tomé and Príncipe', MO: 'Macau', VA: 'Vatican City',
};
/** Natural Earth has no ISO code for these; the first two are in common use, the rest are its own ids. */
const CODES = { Kosovo: 'XK', 'N. Cyprus': 'CYN', Somaliland: 'SOL' };

const countries = [];
for (const { properties: p } of await load('ne_50m_admin_0_countries')) {
  const a2 = CODES[p.NAME] ?? (p.ISO_A2_EH !== '-99' ? p.ISO_A2_EH : null);
  if (!a2 || p.NAME === 'Ashmore and Cartier Is.' || p.NAME === 'Indian Ocean Ter.') continue;
  countries.push({
    a2,
    id: p.ISO_N3_EH !== '-99' ? p.ISO_N3_EH : p.NAME,
    name: NAMES[a2] ?? p.NAME_LONG,
    continent: p.CONTINENT,
    subregion: p.SUBREGION,
    at: [round(p.LABEL_X), round(p.LABEL_Y)],
    rank: p.LABELRANK,
  });
}
// Only in the 10m set, but outlets report from it.
countries.push({ a2: 'GI', id: '292', name: 'Gibraltar', continent: 'Europe', subregion: 'Southern Europe', at: [-5.35, 36.14], rank: 6 });
countries.sort((a, b) => a.a2.localeCompare(b.a2));
writeFileSync(join(out, 'countries.json'), `[\n${countries.map((c) => JSON.stringify(c)).join(',\n')}\n]\n`);

// [name, lon, lat, alpha-2, rank 0 (largest) to 10, 1 for a national capital]
const SPELLING = { Odessa: 'Odesa', Taizz: 'Taiz', Bogota: 'Bogotá' };
const places = [
  // Often in the news, missing from Natural Earth or too small for the cut below.
  ['Gaza City', 34.46, 31.5, 'PS', 4, 0],
  ['Khan Younis', 34.3, 31.35, 'PS', 7, 0],
  ['Rafah', 34.25, 31.29, 'PS', 7, 0],
  ['Pokrovsk', 37.18, 48.28, 'UA', 7, 0],
];
const have = new Set(places.map((p) => p[0]));
for (const { properties: p } of await load('ne_10m_populated_places_simple')) {
  const capital = p.adm0cap === 1;
  if (!capital && p.pop_max < 100_000 && p.scalerank > 5) continue;
  const a2 = CODES[p.adm0name] ?? (p.iso_a2 && p.iso_a2 !== '-99' ? p.iso_a2 : null);
  if (!a2) continue;
  const name = p.iso_a2 === 'US' ? p.name : (SPELLING[p.name] ?? p.name);
  if (have.has(name) || name === 'Gaza') continue;
  places.push([name, round(p.longitude), round(p.latitude), a2, p.scalerank, capital ? 1 : 0]);
}
places.sort((a, b) => a[4] - b[4] || b[5] - a[5] || a[0].localeCompare(b[0]));
writeFileSync(join(out, 'places.json'), `[\n${places.map((x) => JSON.stringify(x)).join(',\n')}\n]\n`);

console.log(`${countries.length} countries, ${places.length} places`);
