import { describe, expect, it } from 'vitest';
import { EventIndex } from '../src/cluster/index.js';
import { grown } from '../src/cluster/pipeline.js';

const H = 3_600_000;
const P = { threshold: 0.7, windowHours: 48, maxAgeHours: 96 };
/** Unit vector in 4 dims. */
const v = (...x: number[]) => {
  const n = Math.hypot(...x);
  return Float32Array.from(x, (c) => c / n);
};
let n = 0;
/** Every report comes from an outlet of its own unless the test says otherwise. */
const add = (ix: EventIndex, id: number, known: number | null, vec: Float32Array, at: number, outlet = `outlet ${n++}`) =>
  ix.commit(id, ix.preview(known, vec, at), at, [outlet]);
const near = (ix: EventIndex, vec: Float32Array, at: number, outlet = 'someone new') => ix.nearest(vec, at, outlet);

describe('EventIndex', () => {
  it('matches the most similar active event above the threshold', () => {
    const ix = new EventIndex(P, 4, 1);
    add(ix, 1, null, v(1, 0, 0, 0), 0);
    add(ix, 2, null, v(0, 1, 0, 0), 0); // grows past the initial capacity
    expect(near(ix, v(1, 0.2, 0, 0), H)).toMatchObject({ eventId: 1 });
    expect(near(ix, v(0.1, 1, 0, 0), H)).toMatchObject({ eventId: 2 });
    expect(near(ix, v(0, 0, 1, 0), H)).toBeNull();
  });

  it('compares with the average member, so a loose event stops taking in its whole topic', () => {
    const ix = new EventIndex(P, 4);
    // Three articles that share only a topic (dimension 0): each pair has cosine 0.5.
    const members = [v(1, 1, 0, 0), v(1, 0, 1, 0), v(1, 0, 0, 1)];
    members.forEach((m, i) => add(ix, 1, i ? 1 : null, m, 0));
    const onTopic = v(1, 0, 0, 0);
    const state = ix.preview(1, onTopic, 0);
    const toCentroid = v(...members.reduce((s, m) => s.map((x, i) => x + m[i]!), [0, 0, 0, 0])).reduce((s, x, i) => s + x * onTopic[i]!, 0);
    expect(toCentroid).toBeGreaterThan(0.85); // a centroid comparison would take it
    expect(near(ix, onTopic, 0)?.similarity).toBeCloseTo(Math.SQRT1_2, 5); // the mean similarity is only 0.707
    expect(near(ix, v(1, 0.5, 0, 0), 0)?.similarity ?? 0).toBeLessThan(0.8);
    expect(state.cohesion).toBeLessThan(0.9);
  });

  it('ends an event after the quiet window or its maximum age', () => {
    const ix = new EventIndex(P, 4);
    const a = v(1, 0, 0, 0);
    add(ix, 1, null, a, 0);
    expect(near(ix, a, 47 * H)).not.toBeNull();
    expect(near(ix, a, 49 * H)).toBeNull();
    for (const t of [40, 80, 95]) add(ix, 1, 1, a, t * H);
    expect(near(ix, a, 96 * H)).not.toBeNull();
    expect(near(ix, a, 97 * H)).toBeNull(); // still busy, but older than maxAgeHours
    ix.prune(97 * H);
    expect(ix.size).toBe(0);
  });

  it('lets old articles fade, so an event follows its story', () => {
    const ix = new EventIndex(P, 4);
    for (let i = 0; i < 5; i++) add(ix, 1, i ? 1 : null, v(1, 0, 0, 0), 0);
    const later = ix.preview(1, v(1, 1, 0, 0), 48 * H);
    expect(later.weight).toBeCloseTo(1 + 5 * Math.exp(-2), 5);
  });

  it('stores what reload needs: centroid, cohesion and weight give the same answers back', () => {
    const ix = new EventIndex(P, 4);
    add(ix, 1, null, v(1, 0.3, 0, 0), 0);
    const s = ix.preview(1, v(1, 0, 0.4, 0), H);
    ix.commit(1, s, H, ['a', 'b']);
    const reloaded = new EventIndex(P, 4);
    reloaded.commit(1, s, H, ['a', 'b']);
    const probe = v(1, 0.1, 0.1, 0);
    expect(near(reloaded, probe, H)!.similarity).toBeCloseTo(near(ix, probe, H)!.similarity, 5);
  });

  it('asks more of an outlet the event already has: its articles look alike whatever they are about', () => {
    const ix = new EventIndex(P, 4);
    add(ix, 1, null, v(1, 0, 0, 0), 0, 'Yonhap');
    const similar = v(0.75, 0.66, 0, 0); // 0.75 to the event, 0.05 over the threshold
    expect(near(ix, similar, H, 'Reuters')).toMatchObject({ eventId: 1 });
    expect(near(ix, similar, H, 'Yonhap')).toBeNull();
    expect(near(ix, v(1, 0.1, 0, 0), H, 'Yonhap')).toMatchObject({ eventId: 1 }); // a rewrite of the same report still joins
  });

  it('finds the event that tells the same story, and makes one of the two', () => {
    const ix = new EventIndex(P, 4);
    add(ix, 1, null, v(1, 0.6, 0, 0), 0, 'Reuters');
    add(ix, 2, null, v(1, -0.6, 0, 0), H, 'AFP'); // 0.47 apart: two events
    expect(ix.twin(1)).toBeNull();
    for (const outlet of ['BBC', 'DW', 'NHK']) add(ix, 2, 2, v(1, 0.3, 0, 0), 2 * H, outlet); // the coverage moves towards the first
    expect(ix.twin(2)).toMatchObject({ eventId: 1 });
    expect(ix.twin(1)).toMatchObject({ eventId: 2 });
    const state = ix.previewMerge(1, 2);
    ix.merge(2, 1, state);
    expect(ix.size).toBe(1);
    expect(state.weight).toBeCloseTo(3 + Math.exp(-1 / 24) + Math.exp(-2 / 24), 5);
    expect(near(ix, v(1, 0.3, 0, 0), 95 * H + 1)).toBeNull(); // quiet for 48 h
    expect(near(ix, v(1, 0.3, 0, 0), 3 * H, 'Reuters')!.similarity).toBeLessThan(near(ix, v(1, 0.3, 0, 0), 3 * H)!.similarity); // took the outlets over
  });

  it('does not merge two runs of articles by the same outlet on their likeness alone', () => {
    const [a, b] = [v(1, 0.4, 0, 0), v(1, -0.4, 0, 0)]; // 0.72 apart
    const ix = new EventIndex({ ...P, threshold: 0.65 }, 4);
    add(ix, 1, null, a, 0, 'Yonhap');
    add(ix, 2, null, b, 0, 'Yonhap');
    expect(ix.twin(1)).toBeNull();
    add(ix, 2, 2, b, 0, 'Reuters');
    add(ix, 1, 1, a, 0, 'AFP');
    expect(ix.twin(1)).toMatchObject({ eventId: 2 });
  });

  it('reuses the slots of dropped events', () => {
    const ix = new EventIndex(P, 4, 1);
    add(ix, 1, null, v(1, 0, 0, 0), 0);
    ix.drop(1);
    add(ix, 2, null, v(0, 1, 0, 0), 0);
    expect(near(ix, v(0, 1, 0, 0), 0)).toMatchObject({ eventId: 2 });
    expect(near(ix, v(1, 0, 0, 0), 0)).toBeNull();
  });
});

describe('grown', () => {
  it('is true each time the outlets have doubled, from three on', () => {
    expect([1, 2, 3, 4, 5, 6, 8, 11, 12].filter((n) => grown(n, 1))).toEqual([3, 4, 5, 6, 8, 11, 12]);
    expect(grown(5, 3)).toBe(false);
    expect(grown(6, 3)).toBe(true);
    expect(grown(2, null)).toBe(false);
    expect(grown(3, 3)).toBe(false);
  });
});
