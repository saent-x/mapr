// The basemap: Natural Earth countries (public domain) as topology files served with the page.
// 1:110m draws at once; 1:50m replaces it when the map closes in.
import earcut from 'earcut';
import { feature, mesh } from 'topojson-client';
import type { GeometryCollection, Topology } from 'topojson-specification';
import { list as countryList } from '../geo';
import { RAD, wrapLon, type LonLat } from './proj';

export type Box = [w: number, s: number, e: number, n: number];

/** One outline and its holes. Longitudes run on past ±180 instead of jumping. */
type Rings = Array<Array<[number, number]>>;

export interface Shape {
  a2: string;
  polys: Rings[];
  boxes: Box[];
}

export interface World {
  detail: 110 | 50;
  shapes: Shape[];
  /** Line pieces: lon, lat, 0, lon, lat, 0 in radians. */
  coast: Float32Array;
  borders: Float32Array;
  /** Triangles: lon, lat in degrees, country number. */
  fills: Float32Array;
}

type Countries = Topology<{ countries: GeometryCollection<{ name: string }> }>;

const byId = new Map(countryList.map((c) => [c.id, c]));
/** 1-based place of each country in the table; 0 is sea. */
export const countryNumber = new Map(countryList.map((c, i) => [c.a2, i + 1]));

const STEP = 1.5;

/** Push a line as short pieces, cut at the antimeridian so the sheet never draws across itself. */
export function pushLine(out: number[], line: ReadonlyArray<readonly number[]>, alt = 0) {
  for (let i = 1; i < line.length; i++) {
    let [x0, y0] = line[i - 1] as [number, number];
    let [x1, y1] = line[i] as [number, number];
    if (x1 - x0 > 180) x1 -= 360;
    else if (x0 - x1 > 180) x1 += 360;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / STEP));
    for (let j = 0; j < n; j++) {
      const ax = x0 + ((x1 - x0) * j) / n;
      const ay = y0 + ((y1 - y0) * j) / n;
      const bx = x0 + ((x1 - x0) * (j + 1)) / n;
      const by = y0 + ((y1 - y0) * (j + 1)) / n;
      const mid = (ax + bx) / 2;
      const turn = wrapLon(mid) - mid;
      const cl = (v: number) => Math.max(-180, Math.min(180, v + turn));
      out.push(cl(ax) * RAD, ay * RAD, alt, cl(bx) * RAD, by * RAD, alt);
    }
  }
}

function unwrap(ring: number[][]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let shift = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i] as [number, number];
    if (i) {
      const d = x + shift - out[i - 1]![0];
      if (d > 180) shift -= 360;
      else if (d < -180) shift += 360;
    }
    out.push([x + shift, y]);
  }
  // a ring that goes round the pole (Antarctica) closes along the bottom of the sheet
  const [first, last] = [out[0]!, out[out.length - 1]!];
  if (Math.abs(first[0] - last[0]) > 180) {
    const y = first[1] < 0 ? -90 : 90;
    out.push([last[0], y], [first[0], y], [first[0], first[1]]);
  }
  return out;
}

const boxOf = (ring: Array<[number, number]>): Box => {
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of ring) {
    w = Math.min(w, x);
    e = Math.max(e, x);
    s = Math.min(s, y);
    n = Math.max(n, y);
  }
  return [w, s, e, n];
};

export function buildWorld(topo: Countries, detail: 110 | 50): World {
  const shapes: Shape[] = [];
  const fills: number[] = [];
  for (const f of feature(topo, topo.objects.countries).features) {
    const c = byId.get(String(f.id ?? f.properties.name));
    if (!c || (f.geometry.type !== 'Polygon' && f.geometry.type !== 'MultiPolygon')) continue;
    const src = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const polys = src.map((p) => p.map(unwrap));
    shapes.push({ a2: c.a2, polys, boxes: polys.map((p) => boxOf(p[0]!)) });
    const num = countryNumber.get(c.a2)!;
    for (const p of polys) {
      const flat: number[] = [];
      const holes: number[] = [];
      for (const [i, ring] of p.entries()) {
        if (i) holes.push(flat.length / 2);
        for (const [x, y] of ring) flat.push(x, y);
      }
      for (const k of earcut(flat, holes)) fills.push(flat[k * 2]!, flat[k * 2 + 1]!, num);
    }
  }
  const lines = (m: { coordinates: number[][][] }) => {
    const out: number[] = [];
    for (const l of m.coordinates) pushLine(out, l);
    return new Float32Array(out);
  };
  return {
    detail,
    shapes,
    coast: lines(mesh(topo, topo.objects.countries, (a, b) => a === b)),
    borders: lines(mesh(topo, topo.objects.countries, (a, b) => a !== b)),
    fills: new Float32Array(fills),
  };
}

const cache = new Map<number, Promise<World>>();
export function loadWorld(detail: 110 | 50): Promise<World> {
  let p = cache.get(detail);
  if (!p) {
    p = fetch(`/geo/world-${detail}m.json`)
      .then((r) => {
        if (!r.ok) throw new Error(`basemap ${r.status}`);
        return r.json() as Promise<Countries>;
      })
      .then((t) => buildWorld(t, detail));
    p.catch(() => cache.delete(detail));
    cache.set(detail, p);
  }
  return p;
}

function inside(x: number, y: number, rings: Rings): boolean {
  let hit = false;
  for (const r of rings)
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i]!;
      const [xj, yj] = r[j]!;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
  return hit;
}

/** The country at a place, as ISO alpha-2. */
export function countryAt(w: World, [lon, lat]: LonLat): string | null {
  for (const s of w.shapes)
    for (const [i, b] of s.boxes.entries()) {
      if (lat < b[1] || lat > b[3]) continue;
      for (const x of [lon, lon - 360, lon + 360]) if (x >= b[0] && x <= b[2] && inside(x, lat, s.polys[i]!)) return s.a2;
    }
  return null;
}

const area = (ring: Array<[number, number]>) => {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
    a += (ring[i]![0] - ring[j]![0]) * RAD * (Math.sin(ring[i]![1] * RAD) + Math.sin(ring[j]![1] * RAD));
  return Math.abs(a / 2);
};

/**
 * The box a country is known by: its main landmass and any part at least a quarter that size, so
 * France is France without Guiana and the United States without Alaska. East may pass 180.
 */
export function countryBox(w: World, a2: string): Box | null {
  const s = w.shapes.find((x) => x.a2 === a2);
  if (!s) return null;
  const areas = s.polys.map((p) => area(p[0]!));
  const big = Math.max(...areas);
  const main = s.boxes[areas.indexOf(big)]!;
  return joinBoxes([main, ...s.boxes.filter((b, i) => b !== main && areas[i]! >= big / 4)]);
}

/** One box around several, going the short way round the globe. */
export function joinBoxes(boxes: Box[]): Box | null {
  const [first, ...rest] = boxes;
  if (!first) return null;
  const out: Box = [...first];
  for (const b of rest) {
    const mid = (out[0] + out[2]) / 2;
    const turn = 360 * Math.round((mid - (b[0] + b[2]) / 2) / 360);
    out[0] = Math.min(out[0], b[0] + turn);
    out[2] = Math.max(out[2], b[2] + turn);
    out[1] = Math.min(out[1], b[1]);
    out[3] = Math.max(out[3], b[3]);
  }
  return out;
}

/** Sizes for the country names: the square root of the area, in radians. */
export function countrySizes(w: World): Map<string, number> {
  return new Map(w.shapes.map((s) => [s.a2, Math.sqrt(Math.max(...s.polys.map((p) => area(p[0]!))))]));
}
