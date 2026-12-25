// The one camera both views share. A point is placed either on a unit sphere turned so the
// centre faces the viewer, or on the Equal Earth sheet laid on the tangent plane at that
// centre. Equal Earth keeps areas, so both have the same scale where they touch, and `flat`
// (0 to 1) blends one into the other. shaders.ts does the same sums on the GPU.

export type LonLat = [number, number];

export const RAD = Math.PI / 180;
export const DEG = 180 / Math.PI;
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

const A1 = 1.340264;
const A2 = -0.081106;
const A3 = 0.000893;
const A4 = 0.003796;
const M = Math.sqrt(3) / 2;

/** Equal Earth, radians in, unit-sphere scale out. */
export function equalEarth(lon: number, lat: number): [number, number] {
  const t = Math.asin(M * Math.sin(lat));
  const t2 = t * t;
  const t6 = t2 * t2 * t2;
  return [(lon * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2))), t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2))];
}

/** Half width and half height of the sheet. */
export const SHEET: [number, number] = [equalEarth(Math.PI, 0)[0], equalEarth(0, Math.PI / 2)[1]];

/** Back from the sheet to radians, or null off its edge. */
export function equalEarthInverse(x: number, y: number): [number, number] | null {
  if (Math.abs(y) > SHEET[1]) return null;
  let t = y;
  for (let i = 0; i < 12; i++) {
    const t2 = t * t;
    const t6 = t2 * t2 * t2;
    const d = (t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2)) - y) / (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2));
    t -= d;
    if (Math.abs(d) < 1e-9) break;
  }
  const t2 = t * t;
  const t6 = t2 * t2 * t2;
  const lon = (M * x * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2))) / Math.cos(t);
  if (Math.abs(lon) > Math.PI + 1e-6) return null;
  return [lon, Math.asin(clamp(Math.sin(t) / M, -1, 1))];
}

export interface Screen {
  x: number;
  y: number;
  /** Above 0 when the globe does not hide the point; grows towards the viewer. */
  vis: number;
  /** In front of the camera. */
  front: boolean;
}

const FOV = 28 * RAD;

export class Camera {
  /** Centre, degrees. */
  lon = 28;
  lat = 14;
  /** Pixels per radian at the centre. */
  scale = 400;
  /** 0 globe, 1 flat sheet. */
  flat = 0;
  /** Lean away from straight down, radians. */
  pitch = 0;
  w = 1;
  h = 1;
  /** Where the centre sits on screen. */
  ox = 0;
  oy = 0;

  /** Focal length in pixels. */
  get focal() {
    return this.h / (2 * Math.tan(FOV / 2));
  }
  /** Camera distance from the centre point. */
  get dist() {
    return this.focal / this.scale;
  }

  /** The scale at which the globe shows with this radius in pixels. */
  scaleForRadius(px: number) {
    return this.focal / (Math.sqrt(1 + (this.focal / px) ** 2) - 1);
  }

  /** Rotation taking the centre to +z, column-major for WebGL. */
  rotation(): number[] {
    const l = this.lon * RAD;
    const p = this.lat * RAD;
    const [sl, cl, sp, cp] = [Math.sin(l), Math.cos(l), Math.sin(p), Math.cos(p)];
    return [cl, -sl * sp, sl * cp, 0, cp, sp, -sl, -cl * sp, cl * cp];
  }

  centre(): [number, number] {
    return equalEarth(wrapLon(this.lon) * RAD, this.lat * RAD);
  }

  /** Position in the camera's local frame: x right, y north, z towards the viewer, globe at the origin. */
  local(lon: number, lat: number, alt = 0): [number, number, number] {
    const l = lon * RAD;
    const p = lat * RAD;
    let gx = 0;
    let gy = 0;
    let gz = 0;
    if (this.flat < 1) {
      const dl = l - this.lon * RAD;
      const c = this.lat * RAD;
      const cp = Math.cos(p);
      const x = cp * Math.sin(dl);
      const y = Math.sin(p);
      const z = cp * Math.cos(dl);
      const r = 1 + alt;
      gx = x * r;
      gy = (y * Math.cos(c) - z * Math.sin(c)) * r;
      gz = (y * Math.sin(c) + z * Math.cos(c)) * r;
      if (this.flat === 0) return [gx, gy, gz];
    }
    const [fx, fy] = equalEarth(l, p);
    const [cx, cy] = this.centre();
    const f = this.flat;
    return [gx + (fx - cx - gx) * f, gy + (fy - cy - gy) * f, gz + (1 + alt - gz) * f];
  }

  /** The eye in the local frame. */
  eye(): [number, number, number] {
    const d = this.dist;
    return [0, -d * Math.sin(this.pitch), 1 + d * Math.cos(this.pitch)];
  }

  project(lon: number, lat: number, alt = 0): Screen {
    const p = this.local(lon, lat, alt);
    const e = this.eye();
    const [qx, qy, qz] = [p[0] - e[0], p[1] - e[1], p[2] - e[2]];
    const [s, c] = [Math.sin(this.pitch), Math.cos(this.pitch)];
    const depth = qy * s - qz * c;
    const up = qy * c + qz * s;
    const F = this.focal;
    const front = depth > 1e-4;
    return {
      x: this.ox + (front ? (F * qx) / depth : 0),
      y: this.oy - (front ? (F * up) / depth : 0),
      vis: this.flat >= 1 ? 1 : occlusion(p, e) + this.flat * 2,
      front,
    };
  }

  /** The place under a pixel, or null off the globe or sheet. */
  unproject(x: number, y: number): LonLat | null {
    const F = this.focal;
    const u = (x - this.ox) / F;
    const v = (this.oy - y) / F;
    const [s, c] = [Math.sin(this.pitch), Math.cos(this.pitch)];
    const dir: [number, number, number] = [u, v * c + s, v * s - c];
    const e = this.eye();
    if (this.flat > 0.5) {
      const t = (1 - e[2]) / dir[2];
      if (!(t > 0)) return null;
      const [cx, cy] = this.centre();
      const ll = equalEarthInverse(e[0] + dir[0] * t + cx, e[1] + dir[1] * t + cy);
      return ll && [ll[0] * DEG, ll[1] * DEG];
    }
    const a = dir[0] ** 2 + dir[1] ** 2 + dir[2] ** 2;
    const b = 2 * (e[0] * dir[0] + e[1] * dir[1] + e[2] * dir[2]);
    const k = e[0] ** 2 + e[1] ** 2 + e[2] ** 2 - 1;
    const D = b * b - 4 * a * k;
    if (D < 0) return null;
    const t = (-b - Math.sqrt(D)) / (2 * a);
    if (t < 0) return null;
    const [px, py, pz] = [e[0] + dir[0] * t, e[1] + dir[1] * t, e[2] + dir[2] * t];
    const cl = this.lat * RAD;
    const wy = py * Math.cos(cl) + pz * Math.sin(cl);
    const wz = pz * Math.cos(cl) - py * Math.sin(cl);
    return [wrapLon(this.lon + Math.atan2(px, wz) * DEG), Math.asin(clamp(wy, -1, 1)) * DEG];
  }
}

/** Above 0 when the unit sphere does not stand between p and the eye. */
function occlusion(p: [number, number, number], e: [number, number, number]): number {
  const pe = p[0] * e[0] + p[1] * e[1] + p[2] * e[2];
  const dx = p[0] - e[0];
  const dy = p[1] - e[1];
  const dz = p[2] - e[2];
  const t = clamp(-(e[0] * dx + e[1] * dy + e[2] * dz) / (dx * dx + dy * dy + dz * dz), 0, 1);
  const near = Math.hypot(e[0] + dx * t, e[1] + dy * t, e[2] + dz * t);
  return Math.max(pe - 1, near - 1);
}

/** Great-circle angle between two places, radians. */
export function angle(a: LonLat, b: LonLat): number {
  const [l1, p1, l2, p2] = [a[0] * RAD, a[1] * RAD, b[0] * RAD, b[1] * RAD];
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Points along the great circle from a to b, `n` steps. */
export function arc(a: LonLat, b: LonLat, n: number): LonLat[] {
  const d = angle(a, b);
  if (d < 1e-6) return [a, b];
  const v = ([lon, lat]: LonLat) => [Math.cos(lat * RAD) * Math.cos(lon * RAD), Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD)] as const;
  const [va, vb] = [v(a), v(b)];
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n;
    const [ka, kb] = [Math.sin((1 - t) * d) / Math.sin(d), Math.sin(t * d) / Math.sin(d)];
    const [x, y, z] = [va[0] * ka + vb[0] * kb, va[1] * ka + vb[1] * kb, va[2] * ka + vb[2] * kb];
    return [Math.atan2(y, x) * DEG, Math.atan2(z, Math.hypot(x, y)) * DEG];
  });
}

/** Where the sun stands overhead at a moment. */
export function subsolar(ms: number): LonLat {
  const d = new Date(ms);
  const doy = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 864e5;
  const B = ((2 * Math.PI) / 365) * (doy - 81);
  const eot = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B); // minutes
  const hours = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  return [wrapLon((12 - hours - eot / 60) * 15), 23.44 * Math.sin(B)];
}
