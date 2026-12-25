import { describe, expect, it } from 'vitest';
import { angle, arc, Camera, equalEarth, equalEarthInverse, RAD, SHEET, subsolar, wrapLon } from '../src/client/map/proj';
import { joinBoxes } from '../src/client/map/world';

const camera = (over: Partial<Camera>) => Object.assign(new Camera(), { w: 1200, h: 800, ox: 600, oy: 400, scale: 400 }, over);

describe('Equal Earth', () => {
  it('goes there and back', () => {
    for (const [lon, lat] of [[0, 0], [120, 45], [-170, -60], [30, 85]] as const) {
      const back = equalEarthInverse(...equalEarth(lon * RAD, lat * RAD))!;
      expect(back[0] / RAD).toBeCloseTo(lon, 5);
      expect(back[1] / RAD).toBeCloseTo(lat, 5);
    }
    expect(equalEarthInverse(SHEET[0] * 1.1, 0)).toBeNull();
    expect(equalEarthInverse(0, SHEET[1] * 1.01)).toBeNull();
  });
});

describe('camera', () => {
  it.each([
    ['globe', { lon: 28, lat: 14 }],
    ['leaning globe', { lon: -70, lat: 40, pitch: 0.6, scale: 1500 }],
    ['sheet', { lon: 12, lat: 4, flat: 1, pitch: 0.4 }],
  ])('%s: a pixel’s place projects back to the pixel', (_, over) => {
    const c = camera(over);
    for (const [x, y] of [[600, 400], [700, 330], [520, 460]] as const) {
      const ll = c.unproject(x, y)!;
      const p = c.project(ll[0], ll[1]);
      expect(p.x).toBeCloseTo(x, 3);
      expect(p.y).toBeCloseTo(y, 3);
      expect(p.vis).toBeGreaterThan(-1e-6);
    }
  });

  it('hides the far side of the globe, and nothing on the sheet', () => {
    expect(camera({ lon: 0, lat: 0 }).project(180, 0).vis).toBeLessThan(0);
    expect(camera({ lon: 0, lat: 0, flat: 1 }).project(179, 0).vis).toBeGreaterThan(0);
  });

  it('keeps the centre still while the globe unrolls', () => {
    for (const flat of [0, 0.3, 0.7, 1]) {
      const p = camera({ lon: 100, lat: 30, flat }).project(100, 30);
      expect([p.x, p.y]).toEqual([expect.closeTo(600, 6), expect.closeTo(400, 6)]);
    }
  });

  it('shows the globe at the radius asked for', () => {
    const c = camera({ lon: 0, lat: 0 });
    c.scale = c.scaleForRadius(300);
    let edge = 0;
    for (let lon = 0; lon < 90; lon += 0.25) {
      const p = c.project(lon, 0);
      if (p.vis > 0) edge = p.x - 600;
    }
    expect(edge).toBeGreaterThan(297);
    expect(edge).toBeLessThan(301);
  });
});

describe('places on the ball', () => {
  it('measures and draws great circles', () => {
    expect(angle([0, 0], [180, 0])).toBeCloseTo(Math.PI, 6);
    const line = arc([170, 10], [-170, 10], 10);
    expect(line).toHaveLength(11);
    expect(Math.abs(line[5]![0])).toBeCloseTo(180, 3);
  });

  it('puts the sun over the right longitude and hemisphere', () => {
    const [lon, lat] = subsolar(Date.UTC(2026, 5, 21, 12));
    expect(Math.abs(lon)).toBeLessThan(2);
    expect(lat).toBeCloseTo(23.4, 0);
    expect(subsolar(Date.UTC(2026, 11, 21, 0))[1]).toBeCloseTo(-23.4, 0);
  });

  it('wraps longitudes and joins boxes across the date line', () => {
    expect(wrapLon(190)).toBe(-170);
    expect(wrapLon(-180)).toBe(-180);
    const b = joinBoxes([[170, -10, 178, 0], [-179, -20, -170, -12]])!;
    expect(b[2] - b[0]).toBeLessThan(30);
  });
});
