// The map: one camera and one renderer for the globe and the flat sheet, the hands on it
// (drag, wheel, pinch, keys), flights, and what the desk asks it to show.
import { list as countryList, type Place } from '../geo';
import { Labels, type Callout, type Candidate, type Name, type Pads } from './labels';
import { arc, Camera, clamp, RAD, SHEET, subsolar, wrapLon, type LonLat } from './proj';
import { inks, type Rgb } from './ink';
import { CUT, DISC, HEAT_H, HEAT_W, LINE_FLOATS, POINT_FLOATS, Renderer, RING, type Palette } from './renderer';
import { countryAt, countryNumber, countrySizes, loadWorld, pushLine, type Box, type World } from './world';

export type Mode = 'globe' | 'flat';
export type Layer = 'events' | 'density' | 'flows' | 'night' | 'labels';
export type Layers = Record<Layer, boolean>;

export interface Mark {
  key: string;
  at: LonLat;
  name: string;
  /** Reporting sources. */
  weight: number;
  /** 0 unrated to 4 critical. */
  sev: number;
  /** Part of the current question's answer, or no question is asked. */
  on: boolean;
  /** 0 to 1: how recent, while the day is replayed. */
  glow: number;
}

export interface Flow {
  key: string;
  from: LonLat;
  to: LonLat;
}

export interface Scene {
  marks: Mark[];
  flows: Flow[];
  fresh: string | null;
  focus: string | null;
  callouts: Callout[];
  /** Tint per country, 0 to 1. */
  tint: Map<string, number>;
  /** A question is asked: what does not match steps back. */
  asked: boolean;
  /** The moment shown, or null for now. */
  time: number | null;
}

export interface Hands {
  onMark(key: string): void;
  onCountry(a2: string): void;
  onSea(): void;
  /** What the pointer rests on, for the hover card. */
  onHover(hit: { mark: string | null; country: string | null; x: number; y: number } | null): void;
  /** The person moved the map themselves. */
  onMove(): void;
  /** The whole map is in view, or not any more. */
  onWhole(whole: boolean): void;
}

const EMPTY: Scene = { marks: [], flows: [], fresh: null, focus: null, callouts: [], tint: new Map(), asked: false, time: null };
const HOME: Record<Mode, { at: LonLat; box: Box }> = {
  globe: { at: [28, 18], box: [-125, -40, 150, 66] },
  flat: { at: [12, 4], box: [-122, -38, 148, 68] },
};
const MAX_SCALE = 9000;
const DETAIL_FROM = 1.9;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const markHeight = (w: number) => Math.min(66, 9 + Math.sqrt(w) * 4.4);

interface Flight {
  from: { at: LonLat; scale: number; flat: number };
  to: { at: LonLat; scale: number; flat: number };
  hump: number;
  t0: number;
  dur: number;
  done?: () => void;
}

export class MapView {
  readonly cam = new Camera();
  private readonly canvas = document.createElement('canvas');
  private renderer: Renderer;
  private readonly labels: Labels;
  private world: World | null = null;
  private scene: Scene = EMPTY;
  private palette: Palette;
  private pads: Pads = { l: 0, r: 0, t: 0, b: 0 };
  private originTo: [number, number] = [0, 0];
  private flight: Flight | null = null;
  private spin: [number, number] | null = null;
  private raf = 0;
  private stale = { marks: true, labels: true, world: false, tints: true, heat: true };
  private last = 0;
  private lastLabels = 0;
  private lastHeat = 0;
  /** The hands moved the camera since the last frame. */
  private moved = false;
  private touched = 0;
  private asleep = false;
  private lost = false;
  private hover: { country: string | null; mark: string | null } = { country: null, mark: null };
  private beads: Array<{ pts: Array<[number, number, number]>; off: number; on: boolean }> = [];
  private names: Name[] = [];
  private tips = new Map<string, Candidate>();
  private ordered: Candidate[] = [];
  private sun: Rgb = [0, 0, 1];
  private sunAt = 0;
  private born = new Map<string, number>();
  private pointed: string | null = null;
  mode: Mode;

  /** Throws where WebGL2 is missing. */
  constructor(
    private readonly host: HTMLElement,
    private readonly hands: Hands,
    readonly layers: Layers,
    mode: Mode,
    private readonly phone: () => boolean,
  ) {
    this.mode = mode;
    this.canvas.className = 'map-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'application');
    this.canvas.setAttribute('aria-label', 'Map');
    host.append(this.canvas);
    this.renderer = new Renderer(this.canvas);
    this.labels = new Labels(host, phone, (key) => hands.onMark(key));
    this.palette = readPalette(host);
    this.cam.flat = mode === 'flat' ? 1 : 0;
    [this.cam.lon, this.cam.lat] = HOME[mode].at;
    this.listen();
    this.resize();
    this.cam.scale = this.homeScale();
    this.lean();
    void this.useWorld(110);
  }

  /* ---------- what to show ---------- */

  setScene(s: Scene) {
    const had = new Set(this.scene.marks.map((m) => m.key));
    if (had.size && s.time === null && this.scene.time === null) {
      const now = performance.now();
      for (const m of s.marks) if (!had.has(m.key)) this.born.set(m.key, now);
      if (this.born.size > 200) this.born.clear();
    }
    this.scene = s;
    this.stale.marks = this.stale.labels = this.stale.tints = this.stale.heat = true;
    this.wake();
  }

  /** Ring one mark, while a list points at it. */
  point(key: string | null) {
    this.pointed = key;
    this.wake();
  }

  setLayer(k: Layer, on: boolean) {
    this.layers[k] = on;
    this.stale.labels = true;
    this.wake();
  }

  setPlaces(places: Place[]) {
    this.names = this.names.filter((n) => n.kind === 'country');
    for (const p of places)
      this.names.push({ key: `p${p.name}${p.at[0]}`, at: p.at, name: p.name, kind: 'city', rank: p.rank + 20, from: (p.capital ? 900 : 1100) * 1.35 ** p.rank });
    this.stale.labels = true;
    this.wake();
  }

  retheme() {
    this.palette = readPalette(this.host);
    this.labels.reset();
    this.stale.marks = this.stale.labels = true;
    this.wake();
  }

  /** Stop drawing while another page covers the map. */
  sleep(on: boolean) {
    this.asleep = on;
    if (!on) {
      this.resize();
      this.wake();
    }
  }

  /* ---------- camera ---------- */

  setPads(p: Pads, now = false) {
    const home = Math.abs(this.cam.scale / this.homeScale() - 1) < 0.02;
    this.pads = p;
    this.originTo = [(p.l + this.cam.w - p.r) / 2, (p.t + this.cam.h - p.b) / 2];
    // a whole map stays whole when a panel opens beside it
    if (home && now) {
      this.cam.scale = this.homeScale();
      this.lean();
    } else if (home && !this.flight) this.fly({ at: this.centre(), scale: this.homeScale() }, 400);
    if (now) [this.cam.ox, this.cam.oy] = this.originTo;
    this.stale.labels = true;
    this.wake();
  }

  setMode(mode: Mode) {
    if (mode === this.mode) return;
    const near = this.cam.scale / this.homeScale();
    this.mode = mode;
    this.touched = performance.now();
    const home = this.homeScale();
    if (near < 1.25) this.fly({ at: HOME[mode].at, scale: home }, 1300);
    else this.fly({ at: this.centre(), scale: clamp(this.cam.scale, home, MAX_SCALE) }, 1300);
  }

  home(done?: () => void) {
    const at: LonLat = this.mode === 'flat' ? HOME.flat.at : [this.cam.lon, HOME.globe.at[1]];
    this.fly({ at, scale: this.homeScale() }, undefined, done);
  }

  centre(): LonLat {
    return [wrapLon(this.cam.lon), this.cam.lat];
  }

  /** Fly until a box fills the free part of the screen. */
  flyBox(box: Box, done?: () => void) {
    const t = this.fit(box);
    this.fly(t, undefined, done);
  }

  flyTo(at: LonLat, done?: () => void) {
    this.fly({ at, scale: Math.max(this.cam.scale, this.homeScale() * (this.mode === 'flat' ? 5 : 3.4)) }, undefined, done);
  }

  zoomBy(f: number) {
    this.touched = performance.now();
    const at = this.flight?.to.at ?? this.centre();
    this.fly({ at, scale: clamp((this.flight?.to.scale ?? this.cam.scale) * f, this.minScale(), MAX_SCALE) }, 320);
  }

  private homeScale(): number {
    const c = this.cam;
    const w = Math.max(160, c.w - this.pads.l - this.pads.r);
    const h = Math.max(160, c.h - this.pads.t - this.pads.b);
    if (this.mode === 'globe') return c.scaleForRadius(this.phone() ? Math.min(w * 0.47, h * 0.42) : Math.min(w * 0.46, h * 0.49));
    const fit = this.fit(HOME.flat.box, HOME.flat.at).scale;
    // taller than the box allows, but beside panels only as far as the oceans can go under them
    return clamp(h / (SHEET[1] * 2.6), fit, this.phone() ? Infinity : fit * 1.15);
  }
  private minScale() {
    return this.homeScale() * 0.8;
  }

  private leanFor(scale: number, flat: number): number {
    // straight down from afar, leaning in as the ground comes close, so spikes stand up
    const k = clamp(Math.log2(scale / (0.55 * this.cam.h)) / 2.4, 0, 1);
    const g = k * k * (3 - 2 * k) * 40 * RAD;
    return g + (24 * RAD + k * 14 * RAD - g) * flat;
  }
  private lean() {
    this.cam.pitch = this.leanFor(this.cam.scale, this.cam.flat);
  }

  /** The centre and scale that put a box inside the free part of the screen. */
  private fit(b: Box, at?: LonLat): { at: LonLat; scale: number } {
    const c = new Camera();
    const flat = this.mode === 'flat' ? 1 : 0;
    Object.assign(c, { w: this.cam.w, h: this.cam.h, flat, ox: 0, oy: 0 });
    const w = b[2] - b[0];
    [c.lon, c.lat] = at ?? [wrapLon((b[0] + b[2]) / 2), clamp((b[1] + b[3]) / 2, -78, 80)];
    const hw = Math.max(80, (c.w - this.pads.l - this.pads.r) / 2 - 24);
    const hh = Math.max(80, (c.h - this.pads.t - this.pads.b) / 2 - 24);
    const pts: LonLat[] = [];
    for (const x of [0, 0.25, 0.5, 0.75, 1]) for (const y of [b[1], (b[1] + b[3]) / 2, b[3]]) pts.push([c.lon - w / 2 + w * x, clamp(y, -85, 85)]);
    let [lo, hi] = [Math.log(60), Math.log(MAX_SCALE * 0.6)];
    for (let i = 0; i < 22; i++) {
      const mid = (lo + hi) / 2;
      c.scale = Math.exp(mid);
      c.pitch = this.leanFor(c.scale, flat);
      const ok = pts.every((p) => {
        const s = c.project(flat ? p[0] : wrapLon(p[0]), p[1]);
        return s.front && s.vis > 0 && Math.abs(s.x) <= hw && Math.abs(s.y) <= hh;
      });
      if (ok) lo = mid;
      else hi = mid;
    }
    const scale = Math.exp(lo);
    if (at) return { at, scale };
    return { at: [c.lon, c.lat], scale: Math.max(scale, this.homeScale()) };
  }

  private fly(to: { at: LonLat; scale: number }, dur?: number, done?: () => void) {
    const c = this.cam;
    const turn = this.mode === 'flat' && c.flat === 1 ? to.at[0] : c.lon + wrapLon(to.at[0] - c.lon);
    const flat = this.mode === 'flat' ? 1 : 0;
    const far = Math.hypot((turn - c.lon) * Math.cos(((c.lat + to.at[1]) / 2) * RAD), to.at[1] - c.lat) * RAD;
    const span = far * Math.min(c.scale, to.scale);
    this.spin = null;
    this.flight?.done?.();
    this.flight = {
      from: { at: [c.lon, c.lat], scale: c.scale, flat: c.flat },
      to: { at: [turn, to.at[1]], scale: to.scale, flat },
      // rise on the way when the trip is longer than the screen
      hump: Math.log2(1 + span / (c.w * 0.8)) * 0.8,
      t0: performance.now(),
      dur: reduced.matches ? 0 : dur ?? clamp(650 + far * 650 + Math.abs(Math.log2(to.scale / c.scale)) * 220, 700, 2200),
      done,
    };
    this.wake();
  }

  /* ---------- hands ---------- */

  private listen() {
    const el = this.canvas;
    const down = new Map<number, { x: number; y: number }>();
    let moved = 0;
    let pinch = 0;
    let trail: Array<{ x: number; y: number; t: number }> = [];
    const at = (e: PointerEvent | MouseEvent | WheelEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const mid = () => {
      const p = [...down.values()];
      return { x: p.reduce((s, q) => s + q.x, 0) / p.length, y: p.reduce((s, q) => s + q.y, 0) / p.length };
    };
    const gap = () => {
      const [a, b] = [...down.values()];
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    };

    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      el.setPointerCapture(e.pointerId);
      down.set(e.pointerId, at(e));
      if (down.size === 1) moved = 0;
      pinch = gap();
      trail = [];
      this.stop();
      this.setHover(null, null);
      this.hands.onHover(null);
      el.classList.add('is-held');
    });
    el.addEventListener('pointermove', (e) => {
      const p = at(e);
      if (!down.has(e.pointerId)) {
        if (e.pointerType !== 'touch') this.feel(p.x, p.y);
        return;
      }
      const before = mid();
      down.set(e.pointerId, p);
      const now = mid();
      const [dx, dy] = [now.x - before.x, now.y - before.y];
      moved += Math.abs(dx) + Math.abs(dy);
      if (down.size > 1) {
        const g = gap();
        if (pinch && g) this.zoomAt(g / pinch, now.x, now.y);
        moved += Math.abs(g - pinch);
        pinch = g;
      }
      if (moved < 4) return;
      this.pan(dx, dy);
      trail.push({ ...now, t: e.timeStamp });
      if (trail.length > 6) trail.shift();
      this.hands.onMove();
    });
    const up = (e: PointerEvent) => {
      if (!down.delete(e.pointerId)) return;
      pinch = gap();
      if (down.size) return;
      el.classList.remove('is-held');
      if (e.type === 'pointerup' && moved < 4) {
        const p = at(e);
        this.click(p.x, p.y, e.pointerType === 'touch' ? 22 : 12);
        return;
      }
      const [a, b] = [trail[0], trail[trail.length - 1]];
      if (a && b && b.t > a.t && e.timeStamp - b.t < 60 && !reduced.matches) {
        this.spin = [((b.x - a.x) / (b.t - a.t)) * 16, ((b.y - a.y) / (b.t - a.t)) * 16];
        this.wake();
      }
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', (e) => {
      if (down.size) return;
      // the hover card is fed by the canvas only, so leaving for a label clears it
      if (e.pointerType !== 'touch') {
        this.setHover(null, null);
        this.hands.onHover(null);
      }
    });
    el.addEventListener('dblclick', (e) => {
      const p = at(e);
      const ll = this.cam.unproject(p.x, p.y);
      if (ll) this.fly({ at: ll, scale: clamp(this.cam.scale * 2.2, this.minScale(), MAX_SCALE) }, 500);
    });
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.stop();
        const p = at(e);
        const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
        this.zoomAt(Math.exp(-clamp(px, -140, 140) * (e.ctrlKey ? 0.009 : 0.0022)), p.x, p.y);
        this.hands.onHover(null);
        this.hands.onMove();
      },
      { passive: false },
    );
    el.addEventListener('keydown', (e) => {
      const step = 70;
      const pan: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      const p = pan[e.key];
      if (p) {
        this.stop();
        this.pan(...p);
      } else if (e.key === '+' || e.key === '=') this.zoomBy(1.6);
      else if (e.key === '-' || e.key === '_') this.zoomBy(1 / 1.6);
      else if (e.key === '0' || e.key === 'Home') this.home();
      else return;
      e.preventDefault();
      this.hands.onMove();
    });
    el.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    el.addEventListener('webglcontextrestored', () => {
      this.renderer = new Renderer(this.canvas);
      this.lost = false;
      this.stale = { marks: true, labels: true, world: true, tints: true, heat: true };
      this.sunAt = 0;
      // the size is the same as before, but the new renderer has not been told
      this.renderer.resize(this.cam.w, this.cam.h, Math.min(2, devicePixelRatio || 1));
      this.wake();
    });
    document.addEventListener('visibilitychange', this.onVisible);
  }
  private onVisible = () => {
    if (!document.hidden) this.wake();
  };

  private stop() {
    this.touched = performance.now();
    this.spin = null;
    const f = this.flight;
    if (f && f.from.flat !== f.to.flat) this.cam.flat = f.to.flat;
    this.flight = null;
    f?.done?.();
  }

  private pan(dx: number, dy: number) {
    const c = this.cam;
    const s = 1 / c.scale;
    c.lat = clamp(c.lat + ((dy * s) / Math.cos(c.pitch)) / RAD, -82, 82);
    const lon = c.lon - (dx * s) / Math.max(0.25, Math.cos(c.lat * RAD)) / RAD;
    c.lon = this.mode === 'flat' ? clamp(lon, -178, 178) : wrapLon(lon);
    this.touched = performance.now();
    this.moved = true;
    this.wake();
  }

  private zoomAt(f: number, x: number, y: number) {
    const c = this.cam;
    const a = c.unproject(x, y);
    c.scale = clamp(c.scale * f, this.minScale(), MAX_SCALE);
    this.lean();
    const b = a && c.unproject(x, y);
    if (a && b) {
      const d = wrapLon(a[0] - b[0]);
      if (Math.abs(d) < 30) {
        c.lon = this.mode === 'flat' ? clamp(c.lon + d, -178, 178) : wrapLon(c.lon + d);
        c.lat = clamp(c.lat + a[1] - b[1], -82, 82);
      }
    }
    this.touched = performance.now();
    this.moved = true;
    this.detail();
    this.wake();
  }

  private nearest(x: number, y: number, reach: number): string | null {
    if (!this.layers.events) return null;
    let best: string | null = null;
    let bd = reach;
    for (const t of this.tips.values()) {
      const tip = this.cam.project(t.at[0], t.at[1], t.alt);
      if (!tip.front || tip.vis <= 0) continue;
      const foot = this.cam.project(t.at[0], t.at[1], 0);
      // distance to the whole spike, not only its cap
      const [vx, vy] = [tip.x - foot.x, tip.y - foot.y];
      const u = clamp(((x - foot.x) * vx + (y - foot.y) * vy) / (vx * vx + vy * vy || 1), 0, 1);
      const d = Math.hypot(foot.x + vx * u - x, foot.y + vy * u - y);
      if (d < bd) [best, bd] = [t.key, d];
    }
    return best;
  }

  private click(x: number, y: number, reach: number) {
    const m = this.nearest(x, y, reach);
    if (m) return this.hands.onMark(m);
    const ll = this.cam.unproject(x, y);
    const a2 = ll && this.world ? countryAt(this.world, ll) : null;
    if (a2) this.hands.onCountry(a2);
    else this.hands.onSea();
  }

  private queued: [number, number] | null = null;
  private feel(x: number, y: number) {
    if (!this.queued)
      requestAnimationFrame(() => {
        const [px, py] = this.queued!;
        this.queued = null;
        const mark = this.nearest(px, py, 9);
        const ll = this.cam.unproject(px, py);
        const country = ll && this.world ? countryAt(this.world, ll) : null;
        this.setHover(country, mark);
        this.canvas.classList.toggle('is-over', !!(mark || country));
        this.hands.onHover(mark || country ? { mark, country, x: px, y: py } : null);
      });
    this.queued = [x, y];
  }

  private setHover(country: string | null, mark: string | null) {
    if (country !== this.hover.country) {
      const out: number[] = [];
      const s = country ? this.world?.shapes.find((x) => x.a2 === country) : null;
      for (const p of s?.polys ?? []) for (const r of p) pushLine(out, r);
      this.renderer.setHover(new Float32Array(out));
      this.stale.tints = true;
      this.wake();
    }
    this.hover = { country, mark };
  }

  /* ---------- world ---------- */

  private async useWorld(detail: 110 | 50) {
    try {
      const w = await loadWorld(detail);
      if (this.world && this.world.detail === 50) return;
      this.world = w;
      this.stale.world = this.stale.tints = true;
      const sizes = countrySizes(w);
      const cities = this.names.filter((n) => n.kind === 'city');
      this.names = countryList
        .filter((c) => c.a2 !== 'AQ')
        .map((c): Name => {
          const size = sizes.get(c.a2) ?? 0.004;
          return { key: `c${c.a2}`, at: c.at, name: c.name, kind: 'country', rank: -size, from: clamp((c.name.length * 6.6) / size, 500, 7000) };
        })
        .sort((a, b) => a.rank - b.rank);
      this.names.push(...cities);
      this.wake();
    } catch {
      // the finer map is optional; the first one is retried when the view next needs it
      if (detail === 110) setTimeout(() => void this.useWorld(110), 4000);
    }
  }
  private detail() {
    if (this.world?.detail === 110 && this.cam.scale > this.homeScale() * DETAIL_FROM) void this.useWorld(50);
  }

  /* ---------- frames ---------- */

  resize() {
    const [w, h] = [this.host.clientWidth, this.host.clientHeight];
    const c = this.cam;
    if (!w || !h || (w === c.w && h === c.h)) return;
    const k = c.h > 1 ? c.scale / this.homeScale() : 1;
    c.w = w;
    c.h = h;
    this.renderer.resize(w, h, Math.min(2, devicePixelRatio || 1));
    this.setPads(this.pads, true);
    c.scale = this.homeScale() * k;
    this.lean();
    this.stale.labels = true;
    this.wake();
  }

  private wake() {
    if (!this.raf && !this.asleep && !document.hidden) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (this.asleep || this.lost) return;
    const c = this.cam;
    const dt = Math.min(64, now - this.last || 16);
    // only ambient motion left: half the frames are enough
    const ambient = !this.flight && !this.spin && !this.moved && !this.stale.marks && !this.stale.labels && !this.stale.heat && !this.stale.world && !this.stale.tints;
    if (ambient && now - this.last < 30) {
      this.wake();
      return;
    }
    this.last = now;
    let moving = false;

    if (this.flight) {
      const f = this.flight;
      const t = f.dur ? clamp((now - f.t0) / f.dur, 0, 1) : 1;
      const e = ease(t);
      c.lon = f.from.at[0] + (f.to.at[0] - f.from.at[0]) * e;
      c.lat = f.from.at[1] + (f.to.at[1] - f.from.at[1]) * e;
      c.flat = f.from.flat + (f.to.flat - f.from.flat) * e;
      c.scale = 2 ** (Math.log2(f.from.scale) + Math.log2(f.to.scale / f.from.scale) * e - f.hump * Math.sin(Math.PI * e));
      if (f.from.flat !== f.to.flat) c.lon = wrapLon(c.lon);
      this.lean();
      moving = true;
      if (t >= 1) {
        this.flight = null;
        c.lon = wrapLon(c.lon);
        this.detail();
        f.done?.();
      }
    } else if (this.spin) {
      this.pan(...this.spin);
      const k = 0.93 ** (dt / 16);
      this.spin = [this.spin[0] * k, this.spin[1] * k];
      if (Math.hypot(...this.spin) < 0.15) this.spin = null;
      moving = true;
    }
    const [tx, ty] = this.originTo;
    if (Math.abs(tx - c.ox) + Math.abs(ty - c.oy) > 0.5) {
      const k = reduced.matches ? 1 : 1 - 0.8 ** (dt / 16);
      c.ox += (tx - c.ox) * k;
      c.oy += (ty - c.oy) * k;
      moving = true;
    }

    const idle = !moving && !reduced.matches && now - this.touched > 5000;
    const s = this.scene;
    const drift = idle && this.mode === 'globe' && !s.asked && !s.focus && s.time === null && !this.hover.country && !this.host.matches(':focus-within') && c.scale < this.homeScale() * 1.3;
    if (drift) {
      c.lon = wrapLon(c.lon + dt * 0.0011);
      moving = true;
    }

    if (this.stale.world && this.world) this.renderer.setWorld(this.world);
    if (this.stale.tints) this.renderer.setTints(this.tints());
    if (this.stale.heat && (s.time === null || now - this.lastHeat > 120)) {
      this.lastHeat = now;
      this.stale.heat = false;
      this.renderer.setHeat(this.heat());
    }
    this.shine();
    const growing = this.stale.marks || this.born.size > 0;
    if (growing) this.fillMarks(now);
    const lively = this.fillFx(now);
    // choosing which labels fit is the dear part: while things move, only now and then
    const busy = moving || this.moved || s.time !== null;
    let late = false;
    if (this.stale.labels || busy) {
      if (!busy || now - this.lastLabels > 180) {
        this.lastLabels = now;
        this.layoutLabels();
      } else {
        this.labels.move(c);
        late = true;
      }
    }
    this.moved = false;
    this.stale = { marks: false, labels: late || (moving && !drift), world: this.stale.world && !this.world, tints: false, heat: this.stale.heat };

    this.renderer.draw(c, {
      palette: this.palette,
      night: this.layers.night,
      // density is a view from afar: close in, the events speak for themselves
      density: this.layers.density ? clamp(1.2 - Math.log2(c.scale / this.homeScale()) * 0.4, 0.2, 1) : 0,
      events: this.layers.events,
      arcs: this.layers.flows,
      sun: this.sun,
      alt: this.altOf(),
      grow: this.growth(),
    });
    if (moving || lively || this.born.size || this.stale.labels || this.stale.heat) this.wake();
    else if (!reduced.matches && this.mode === 'globe') this.nap();
  };

  /** Nothing moves now: look again when the globe may start to drift. */
  private napping: ReturnType<typeof setTimeout> | undefined;
  private nap() {
    clearTimeout(this.napping);
    this.napping = setTimeout(() => this.wake(), Math.max(200, 5100 - (performance.now() - this.touched)));
  }

  /** Radians of altitude per pixel of spike. */
  private altOf() {
    return Math.min(1 / this.cam.scale, 1 / (this.homeScale() * 0.9)) * this.growth();
  }
  private growth() {
    return clamp(this.cam.scale / 420, 0.6, 1);
  }

  private shine() {
    const t = this.scene.time ?? Date.now();
    if (Math.abs(t - this.sunAt) < 60_000) return;
    this.sunAt = t;
    const [lon, lat] = subsolar(t);
    const cl = Math.cos(lat * RAD);
    this.sun = [cl * Math.sin(lon * RAD), Math.sin(lat * RAD), cl * Math.cos(lon * RAD)];
    // the line between day and night, dashed by leaving every other piece out
    const ring: number[] = [];
    const cut: LonLat[] = [];
    for (let i = 0; i <= 240; i++) {
      const a = (i / 240) * 2 * Math.PI;
      // a circle 90 degrees from the sun
      const [sl, cl2, sp, cp] = [Math.sin(lon * RAD), Math.cos(lon * RAD), Math.sin(lat * RAD), Math.cos(lat * RAD)];
      const e = [-sl, cl2, 0] as const;
      const n = [-sp * cl2, -sp * sl, cp] as const;
      const v = [0, 1, 2].map((k) => e[k]! * Math.cos(a) + n[k]! * Math.sin(a));
      cut.push([Math.atan2(v[1]!, v[0]!) / RAD, Math.asin(clamp(v[2]!, -1, 1)) / RAD]);
    }
    for (let i = 0; i < 240; i += 2) pushLine(ring, [cut[i]!, cut[i + 1]!]);
    this.renderer.setTerminator(new Float32Array(ring));
  }

  private tints(): Uint8Array {
    const out = new Uint8Array(1024);
    for (const [a2, n] of countryNumber) {
      const v = this.scene.tint.get(a2) ?? 0;
      out[n * 4] = Math.round(clamp(v, 0, 1) * 255);
      out[n * 4 + 1] = a2 === this.hover.country ? 255 : 0;
      out[n * 4 + 2] = this.scene.asked && !v ? 255 : 0;
    }
    return out;
  }

  /** Splat every mark as a soft disc; the surface prints it as a halftone. */
  private heat(): Uint8Array {
    const sum = new Float32Array(HEAT_W * HEAT_H);
    const sev = new Float32Array(HEAT_W * HEAT_H);
    for (const m of this.scene.marks) {
      const amp = (m.on ? 1 : 0) * m.glow * (0.35 + Math.log2(1 + m.weight) * 0.4);
      if (amp <= 0.01) continue;
      const r = 1.1 + Math.log2(1 + m.weight) * 0.34; // degrees
      const ry = (r / 180) * HEAT_H;
      const rx = ry / Math.max(0.2, Math.cos(m.at[1] * RAD));
      const [cx, cy] = [(m.at[0] / 360 + 0.5) * HEAT_W, (m.at[1] / 180 + 0.5) * HEAT_H];
      const severe = m.sev >= 3 ? 1 : 0;
      for (let y = Math.max(0, Math.floor(cy - ry * 2.6)); y <= Math.min(HEAT_H - 1, cy + ry * 2.6); y++)
        for (let x = Math.floor(cx - rx * 2.6); x <= cx + rx * 2.6; x++) {
          const q = ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2;
          if (q > 6.8) continue;
          const v = amp * Math.exp(-q * 0.75);
          const i = y * HEAT_W + (((x % HEAT_W) + HEAT_W) % HEAT_W);
          sum[i]! += v;
          if (severe) sev[i]! += v;
        }
    }
    const out = new Uint8Array(HEAT_W * HEAT_H * 2);
    for (let i = 0; i < sum.length; i++) {
      const v = sum[i]!;
      if (v < 0.01) continue;
      const h = 1 - Math.exp(-v * 0.28);
      out[i * 2] = h * 255;
      out[i * 2 + 1] = h * (sev[i]! / v) * 255;
    }
    return out;
  }

  private inkOf(sev: number): Rgb {
    const p = this.palette;
    return sev >= 4 ? p.critical : sev === 3 ? p.high : sev === 0 ? p.ink3 : p.signal;
  }

  private fillMarks(now: number) {
    const s = this.scene;
    const live = s.marks.filter((m) => m.glow > 0.02);
    const order = live.sort((a, b) => Number(a.on) - Number(b.on) || a.sev - b.sev || a.weight - b.weight);
    const stems = new Float32Array(order.length * LINE_FLOATS);
    const caps = new Float32Array(order.length * 2 * POINT_FLOATS);
    this.tips.clear();
    const altPx = this.altOf();
    for (const [i, m] of order.entries()) {
      const born = this.born.get(m.key);
      const g = born === undefined ? 1 : clamp((now - born) / 700, 0, 1);
      if (g >= 1) this.born.delete(m.key);
      const [x, y] = [m.at[0] * RAD, m.at[1] * RAD];
      const h = markHeight(m.weight) * (0.25 + 0.75 * m.glow) * ease(g) * (m.on ? 1 : 0.35);
      const ink = m.on ? this.inkOf(m.sev) : this.palette.ink3;
      const a = (m.on ? (m.sev <= 1 ? 0.62 : 1) : 0.28) * (0.3 + 0.7 * m.glow);
      const wide = m.sev >= 4 ? 3 : m.sev === 3 ? 2.25 : m.sev === 2 ? 1.75 : 1.25;
      stems.set([x, y, 0, x, y, h, ...ink, a, wide], i * LINE_FLOATS);
      const r = (m.sev >= 4 ? 5 : m.sev === 3 ? 3.75 : m.sev === 2 ? 3 : 2.25) * (m.on ? 1 : 0.8);
      caps.set([x, y, 0, ...ink, a, r + 0.5, CUT], i * 2 * POINT_FLOATS);
      caps.set([x, y, h, ...ink, m.on ? Math.max(a, 0.85) : a, r, DISC], (i * 2 + 1) * POINT_FLOATS);
      if (m.on)
        this.tips.set(m.key, {
          key: m.key,
          at: m.at,
          alt: h * altPx,
          name: m.name,
          count: m.weight,
          severe: m.sev >= 3,
          rank: (m.key === s.focus ? 1e9 : 0) + (m.key === s.fresh ? 1e8 : 0) + m.weight * (1 + Math.max(0, m.sev - 1) * 0.6) * m.glow,
          kind: m.key === s.focus ? 'focus' : m.key === s.fresh ? 'fresh' : 'event',
        });
    }
    this.renderer.stems.set(stems);
    this.renderer.caps.set(caps);
    this.ordered = [...this.tips.values()].sort((a, b) => b.rank - a.rank);
    this.stemHeights = new Map(order.map((m) => [m.key, markHeight(m.weight) * (0.25 + 0.75 * m.glow) * (m.on ? 1 : 0.35)]));

    const arcs: number[] = [];
    const quiet = s.asked;
    this.beads = s.flows.map((f, i) => {
      const line = arc(f.from, f.to, 48);
      const far = Math.min(1, line.length > 2 ? Math.hypot(wrapLon(f.to[0] - f.from[0]), f.to[1] - f.from[1]) / 120 : 0);
      const lift = 14 + 60 * far;
      const pts = line.map((p, k): [number, number, number] => [p[0] * RAD, p[1] * RAD, lift * Math.sin((Math.PI * k) / (line.length - 1))]);
      for (let k = 1; k < pts.length; k++) {
        const [a, b] = [pts[k - 1]!, pts[k]!];
        if (Math.abs(a[0] - b[0]) > 3) continue; // over the edge of the sheet
        arcs.push(...a, ...b, ...this.palette.signal, quiet ? 0.5 : 0.34, 1);
      }
      return { pts, off: (i * 0.37) % 1, on: true };
    });
    this.renderer.arcs.set(new Float32Array(arcs));
  }
  private stemHeights = new Map<string, number>();

  /** Moving things: beads along the arcs, the ring on the newest event, the ring on the chosen one. */
  private fillFx(now: number): boolean {
    const s = this.scene;
    const out: number[] = [];
    let lively = false;
    if (this.layers.flows && !reduced.matches && s.time === null) {
      for (const b of this.beads) {
        const u = ((now / 5200 + b.off) % 1) * (b.pts.length - 1);
        const [i, f] = [Math.floor(u), u % 1];
        const [p, q] = [b.pts[i]!, b.pts[Math.min(i + 1, b.pts.length - 1)]!];
        if (Math.abs(p[0] - q[0]) > 3 || (this.cam.flat > 0.5 && Math.abs(p[1]) > 1.26)) continue;
        out.push(p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f, p[2] + (q[2] - p[2]) * f, ...this.palette.signal, 1, 2, DISC);
      }
      lively ||= this.beads.length > 0;
    }
    const fresh = s.fresh ? this.tips.get(s.fresh) : undefined;
    if (fresh && this.layers.events && !s.asked && !reduced.matches) {
      const u = (now % 1800) / 1800;
      out.push(fresh.at[0] * RAD, fresh.at[1] * RAD, 0, ...this.palette.flash, 1 - u, 6 + u * 24, RING);
      lively = true;
    }
    const focus = s.focus ? this.tips.get(s.focus) : undefined;
    if (focus) out.push(focus.at[0] * RAD, focus.at[1] * RAD, 0, ...this.palette.signal, 1, 16, RING);
    const at = this.pointed && this.pointed !== s.focus ? this.tips.get(this.pointed) : undefined;
    if (at) out.push(at.at[0] * RAD, at.at[1] * RAD, 0, ...this.palette.ink, 1, 13, RING);
    this.renderer.fx.set(new Float32Array(out));
    return lively;
  }

  private whole = true;
  private layoutLabels() {
    const whole = this.cam.scale < this.homeScale() * 1.15;
    if (whole !== this.whole) this.hands.onWhole((this.whole = whole));
    const k = this.altOf();
    for (const t of this.tips.values()) t.alt = (this.stemHeights.get(t.key) ?? 0) * k;
    const show = this.layers.labels;
    this.labels.layout(this.cam, this.pads, show && this.layers.events ? this.ordered : this.ordered.filter((m) => m.kind === 'focus'), show ? this.names : [], this.scene.callouts, this.tips);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.napping);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.labels.destroy();
    this.renderer.destroy();
    this.canvas.remove();
  }
}

function readPalette(host: HTMLElement): Palette {
  const c = inks(host, ['surface', 'ink', 'ink-3', 'line', 'land', 'signal', 'flash', 'high', 'critical']);
  const dark = c.surface[0] < 0.5;
  return { ...c, ink3: c['ink-3'], shade: dark ? [0, 0, 0] : c.ink, shadeBy: dark ? 0.45 : 0.075 };
}
