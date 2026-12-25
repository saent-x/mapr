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
const add = (ix: EventIndex, id: number, known: number | null, vec: Float32Array, at: number) => ix.commit(id, ix.preview(known, vec, at), at);

describe('EventIndex', () => {
  it('matches the most similar active event above the threshold', () => {
    const ix = new EventIndex(P, 4, 1);
    add(ix, 1, null, v(1, 0, 0, 0), 0);
    add(ix, 2, null, v(0, 1, 0, 0), 0); // grows past the initial capacity
    expect(ix.nearest(v(1, 0.2, 0, 0), H)).toMatchObject({ eventId: 1 });
    expect(ix.nearest(v(0.1, 1, 0, 0), H)).toMatchObject({ eventId: 2 });
    expect(ix.nearest(v(0, 0, 1, 0), H)).toBeNull();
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
    expect(ix.nearest(onTopic, 0)?.similarity).toBeCloseTo(Math.SQRT1_2, 5); // the mean similarity is only 0.707
    expect(ix.nearest(v(1, 0.5, 0, 0), 0)?.similarity ?? 0).toBeLessThan(0.8);
    expect(state.cohesion).toBeLessThan(0.9);
  });

  it('ends an event after the quiet window or its maximum age', () => {
    const ix = new EventIndex(P, 4);
    const a = v(1, 0, 0, 0);
    add(ix, 1, null, a, 0);
    expect(ix.nearest(a, 47 * H)).not.toBeNull();
    expect(ix.nearest(a, 49 * H)).toBeNull();
    for (const t of [40, 80, 95]) add(ix, 1, 1, a, t * H);
    expect(ix.nearest(a, 96 * H)).not.toBeNull();
    expect(ix.nearest(a, 97 * H)).toBeNull(); // still busy, but older than maxAgeHours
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
    ix.commit(1, s, H);
    const reloaded = new EventIndex(P, 4);
    reloaded.commit(1, s, H);
    const probe = v(1, 0.1, 0.1, 0);
    expect(reloaded.nearest(probe, H)!.similarity).toBeCloseTo(ix.nearest(probe, H)!.similarity, 5);
  });

  it('reuses the slots of dropped events', () => {
    const ix = new EventIndex(P, 4, 1);
    add(ix, 1, null, v(1, 0, 0, 0), 0);
    ix.drop(1);
    add(ix, 2, null, v(0, 1, 0, 0), 0);
    expect(ix.nearest(v(0, 1, 0, 0), 0)).toMatchObject({ eventId: 2 });
    expect(ix.nearest(v(1, 0, 0, 0), 0)).toBeNull();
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
