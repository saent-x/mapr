// A learned guess at what Clef will say, from the event's vector alone. Clef has judged tens of
// thousands of events here; a logistic regression on their centroids predicts its "relevant" answer
// well enough to order the queue, so the daily budget is spent on news instead of on sport and
// lifestyle. It never decides anything: an event is shown or hidden on Clef's verdict only.

import { fromHalfvec, type Db, type Queryable } from '../db.js';
import type { Logger } from '../log.js';

const MODEL = 'relevance';
const TRAIN_ROWS = 40_000;
const MIN_ROWS = 2_000;
/** One event in this many is queued as a coin flip, so the model keeps seeing what it would skip. */
export const EXPLORE_EVERY = 25;

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

/** 0..n-1 in a fixed random order: rows arrive newest first, and training must not. */
function shuffled(n: number): Uint32Array {
  const a = Uint32Array.from({ length: n }, (_, i) => i);
  let r = 0x9e3779b9;
  for (let i = n - 1; i > 0; i--) {
    r = (Math.imul(r, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((r / 2 ** 32) * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Let requests and timers in between two slices of a long computation. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Logistic regression by averaged SGD with L2. Returns [...weights, bias]. */
export async function fitLogistic(x: Float32Array[], y: boolean[], epochs = 6, rate = 2, l2 = 1e-5): Promise<Float32Array> {
  const dim = x[0]!.length;
  const w = new Float32Array(dim + 1);
  const avg = new Float64Array(dim + 1);
  const pos = y.reduce((n, v) => n + (v ? 1 : 0), 0) / y.length;
  w[dim] = Math.log(Math.max(pos, 1e-3) / Math.max(1 - pos, 1e-3));
  const order = shuffled(x.length);
  let averaged = 0;
  const steps = epochs * x.length;
  for (let s = 0; s < steps; s++) {
    if (s % 4_000 === 0) await breathe();
    const i = order[s % x.length]!;
    const v = x[i]!;
    let z = w[dim]!;
    for (let k = 0; k < dim; k++) z += w[k]! * v[k]!;
    const lr = rate / (1 + (4 * s) / x.length);
    const g = lr * (sigmoid(z) - (y[i] ? 1 : 0));
    const keep = 1 - lr * l2;
    for (let k = 0; k < dim; k++) w[k] = w[k]! * keep - g * v[k]!;
    w[dim]! -= g * 0.1;
    if (s % x.length === x.length - 1 && s > steps / 2) {
      for (let k = 0; k <= dim; k++) avg[k]! += w[k]!;
      averaged++;
    }
  }
  return averaged ? Float32Array.from(avg, (v) => v / averaged) : w;
}

/** Area under the ROC curve: the chance a relevant event is ranked above an irrelevant one. */
export function auc(scores: number[], y: boolean[]): number {
  const order = scores.map((s, i) => [s, y[i]!] as const).sort((a, b) => a[0] - b[0]);
  let rankSum = 0;
  let pos = 0;
  for (const [r, [, label]] of order.entries()) if (label) (rankSum += r + 1), pos++;
  const neg = y.length - pos;
  return pos && neg ? (rankSum - (pos * (pos + 1)) / 2) / (pos * neg) : NaN;
}

export class Prior {
  private weights: Float32Array | null = null;
  private n = 0;

  /** Probability that triage will call an event with this vector relevant; null before the first training. */
  score(v: ArrayLike<number>): number | null {
    const w = this.weights;
    if (!w) return null;
    let z = w[w.length - 1]!;
    for (let k = 0; k < w.length - 1; k++) z += w[k]! * v[k]!;
    return sigmoid(z);
  }

  /** score() for a new event, with the exploration share. */
  relevance(v: ArrayLike<number>): number | null {
    return ++this.n % EXPLORE_EVERY === 0 ? 0.5 : this.score(v);
  }

  set(weights: ArrayLike<number>): void {
    this.weights = Float32Array.from(weights);
  }

  /** Load the last model. Returns when it was trained, or null when there is none. */
  async load(q: Queryable): Promise<Date | null> {
    const r = await q.query<{ weights: number[]; trained_at: Date }>('SELECT weights, trained_at FROM models WHERE name = $1', [MODEL]);
    if (r.rows[0]) this.set(r.rows[0].weights);
    return r.rows[0]?.trained_at ?? null;
  }

  /** Refit on the newest verdicts, checked on the newest tenth of them. */
  async train(db: Db, log: Logger): Promise<{ rows: number; auc: number } | null> {
    const t0 = Date.now();
    const r = await db.query<{ v: Buffer; relevant: boolean }>(
      `SELECT halfvec_send(centroid) AS v, relevant FROM events
       WHERE triaged_at IS NOT NULL AND relevant IS NOT NULL AND centroid IS NOT NULL
       ORDER BY triaged_at DESC LIMIT $1`,
      [TRAIN_ROWS],
    );
    if (r.rows.length < MIN_ROWS) {
      log.info('relevance model waits for more verdicts', { rows: r.rows.length, needs: MIN_ROWS });
      return null;
    }
    const x = r.rows.map((e) => fromHalfvec(e.v));
    const y = r.rows.map((e) => e.relevant);
    const cut = Math.floor(x.length / 10);
    const probe = new Prior();
    probe.set(await fitLogistic(x.slice(cut), y.slice(cut)));
    const held = auc(x.slice(0, cut).map((v) => probe.score(v)!), y.slice(0, cut));
    const metrics = { rows: x.length, auc: Math.round(held * 1000) / 1000, ms: Date.now() - t0 };
    if (!(held > 0.7)) {
      log.warn('relevance model is no better than the last one; kept the old', metrics);
      return null;
    }
    this.set(await fitLogistic(x, y));
    await db.query(
      `INSERT INTO models (name, weights, metrics) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET weights = EXCLUDED.weights, metrics = EXCLUDED.metrics, trained_at = now()`,
      [MODEL, Array.from(this.weights!), metrics],
    );
    log.info('relevance model trained', metrics);
    return metrics;
  }
}
