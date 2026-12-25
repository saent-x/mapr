import { describe, expect, it } from 'vitest';
import { auc, EXPLORE_EVERY, fitLogistic, Prior } from '../src/triage/prior.js';
import { triagePriority } from '../src/jobs/queue.js';

let seed = 1;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;

describe('relevance prior', () => {
  it('learns a direction from noisy verdicts and ranks unseen events by it', async () => {
    const row = () => {
      const y = rnd() > 0.4;
      const x = Float32Array.from({ length: 16 }, () => rnd() * 0.6);
      x[3]! += y ? 0.5 : -0.5;
      const n = Math.hypot(...x);
      return { x: x.map((c) => c / n), y };
    };
    const train = Array.from({ length: 3000 }, row);
    const test = Array.from({ length: 500 }, row);
    const p = new Prior();
    p.set(await fitLogistic(train.map((r) => r.x), train.map((r) => r.y)));
    const scores = test.map((r) => p.score(r.x)!);
    expect(auc(scores, test.map((r) => r.y))).toBeGreaterThan(0.95);
    // Probabilities, not just a ranking.
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    expect(mean).toBeCloseTo(test.filter((r) => r.y).length / test.length, 1);
  });

  it('computes AUC', () => {
    expect(auc([0.1, 0.4, 0.35, 0.8], [false, false, true, true])).toBe(0.75);
  });

  it('says nothing before training, and treats one event in 25 as a coin flip', () => {
    const p = new Prior();
    expect(p.score([1, 0])).toBeNull();
    p.set([5, 0, 0]);
    const got = Array.from({ length: EXPLORE_EVERY }, () => p.relevance([1, 0]));
    expect(got.filter((x) => x === 0.5)).toHaveLength(1);
  });

  it('puts likely and widely reported events first', () => {
    expect(triagePriority(0.9, 1)).toBeGreaterThan(triagePriority(0.5, 1));
    expect(triagePriority(0.5, 4)).toBeGreaterThan(triagePriority(0.9, 1));
    expect(triagePriority(null, 1)).toBe(triagePriority(0.5, 1));
  });
});
