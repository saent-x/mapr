// Workers AI budget gate. Before any AI job runs, today's (UTC) neuron use is
// compared with the ceiling. Over the ceiling, the job is held until the next
// 00:00 UTC reset: nothing is ever skipped or downgraded. When paced, the day's
// ceiling is released evenly over the day (plus a head start), so the budget is
// spent on fresh news all day instead of in one burst after midnight.

import type { Queryable } from '../db.js';

export interface BudgetDecision {
  open: boolean;
  used: number;
  ceiling: number;
  /** When a closed gate opens again: next 00:00 UTC, or when the paced allowance passes `used`. */
  resumeAt: Date | null;
  /** Closed only by pacing: the daily ceiling still has room later today. */
  paced: boolean;
}

const DAY_MS = 86_400_000;

/** How much of `ceiling` is released by `now`: an even share per second of the UTC day, plus `headStartMs`. */
export function pacedAllowance(ceiling: number, now: Date, headStartMs: number): number {
  const sinceMidnight = now.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return ceiling * Math.min(1, (sinceMidnight + headStartMs) / DAY_MS);
}

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/** Closed when today's neurons reach the ceiling, or, when paced, the share of it released so far. */
export function budgetDecision(used: number, ceiling: number, now: Date, paceHeadStartMs?: number): BudgetDecision {
  if (used >= ceiling) return { open: false, used, ceiling, resumeAt: nextUtcMidnight(now), paced: false };
  if (paceHeadStartMs !== undefined && used >= pacedAllowance(ceiling, now, paceHeadStartMs)) {
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const at = midnight + Math.ceil((used / ceiling) * DAY_MS - paceHeadStartMs);
    return { open: false, used, ceiling, resumeAt: new Date(Math.max(at, now.getTime() + 1000)), paced: true };
  }
  return { open: true, used, ceiling, resumeAt: null, paced: false };
}

/** Neurons spent on the UTC day of `now`. */
export async function neuronsUsed(q: Queryable, now: Date): Promise<number> {
  const r = await q.query<{ n: number }>('SELECT mapr_neurons AS n FROM ai_usage WHERE day = $1::date', [utcDay(now)]);
  return Number(r.rows[0]?.n ?? 0);
}

export class BudgetGate {
  constructor(
    private readonly q: Queryable,
    readonly ceiling: number,
    /** Spread the ceiling over the UTC day with this head start; undefined spends it as soon as jobs arrive. */
    readonly paceHeadStartMs?: number,
  ) {}

  async check(now: Date = new Date()): Promise<BudgetDecision> {
    return budgetDecision(await neuronsUsed(this.q, now), this.ceiling, now, this.paceHeadStartMs);
  }
}

/** Add neurons spent today (called after each Workers AI call). */
export async function recordNeurons(q: Queryable, neurons: number, now: Date = new Date()): Promise<void> {
  await q.query(
    `INSERT INTO ai_usage (day, mapr_neurons) VALUES ($1::date, $2)
     ON CONFLICT (day) DO UPDATE SET mapr_neurons = ai_usage.mapr_neurons + EXCLUDED.mapr_neurons`,
    [utcDay(now), neurons],
  );
}
