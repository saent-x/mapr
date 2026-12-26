// One lane of the job queue: runs its kinds one job at a time, most important first. Lanes are
// separate so that a slow summary or a closed AI budget never holds up a place on the map.

import type { Db } from '../db.js';
import type { Logger } from '../log.js';
import { sleep } from '../util/pool.js';
import type { BudgetGate } from './budget.js';
import { backoffMs, MAX_ATTEMPTS } from './queue.js';

export interface Job {
  id: number;
  kind: string;
  payload: unknown;
  attempts: number;
}

export interface JobHandler {
  kind: string;
  run(job: Job, signal: AbortSignal): Promise<void>;
}

export interface RunnerOptions {
  handler: JobHandler;
  log: Logger;
  /** Set for jobs that spend Workers AI neurons: they wait while the gate is closed. */
  budget?: BudgetGate;
  pollMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  staleLockMs?: number;
}

export type RunOutcome = 'idle' | 'done' | 'retry' | 'dead' | 'deferred';

export class JobRunner {
  private lastStaleSweep = 0;
  /** Reset time of the budget hold already logged. */
  private loggedHold = 0;

  constructor(
    private readonly db: Db,
    private readonly o: RunnerOptions,
  ) {}

  /** Unlock jobs whose worker died mid-run (the attempt still counts). */
  async releaseStale(): Promise<number> {
    const r = await this.db.query(
      `UPDATE jobs SET locked_at = NULL, last_error = coalesce(last_error, 'lock expired')
       WHERE kind = $2 AND locked_at IS NOT NULL AND locked_at < now() - make_interval(secs => $1)`,
      [(this.o.staleLockMs ?? 15 * 60_000) / 1000, this.o.handler.kind],
    );
    return r.rowCount ?? 0;
  }

  private async budgetOpen(): Promise<boolean> {
    if (!this.o.budget) return true;
    const gate = await this.o.budget.check();
    const resumeAt = gate.resumeAt?.getTime() ?? 0;
    if (!gate.open && !gate.paced && this.loggedHold !== resumeAt) {
      this.loggedHold = resumeAt;
      this.o.log.warn('daily ai budget spent; jobs wait for the reset', {
        used: gate.used,
        ceiling: gate.ceiling,
        resume_at: gate.resumeAt?.toISOString(),
      });
    }
    return gate.open;
  }

  /** Claim and run at most one ready job. */
  async runOnce(signal: AbortSignal = new AbortController().signal): Promise<RunOutcome> {
    if (Date.now() - this.lastStaleSweep > 60_000) {
      this.lastStaleSweep = Date.now();
      await this.releaseStale();
    }
    if (!(await this.budgetOpen())) return 'deferred';
    const { handler } = this.o;
    const claimed = await this.db.query<{ id: string; kind: string; payload: unknown; attempts: number }>(
      `UPDATE jobs SET locked_at = now(), attempts = attempts + 1, again = false
       WHERE id = (
         SELECT id FROM jobs
         WHERE locked_at IS NULL AND run_after <= now() AND attempts < $1 AND kind = $2
         -- Among equals the newest: when there is more than can be done, it goes to fresh events.
         ORDER BY priority DESC, id DESC
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
       RETURNING id, kind, payload, attempts`,
      [MAX_ATTEMPTS, handler.kind],
    );
    const row = claimed.rows[0];
    if (!row) return 'idle';
    const job: Job = { ...row, id: Number(row.id) };
    const log = this.o.log.child({ job_id: job.id, kind: job.kind, attempt: job.attempts });

    const started = Date.now();
    try {
      await handler.run(job, signal);
      // Unless it was queued again meanwhile: it may have read the event before that change.
      const over = await this.db.query('DELETE FROM jobs WHERE id = $1 AND NOT again', [job.id]);
      if (!over.rowCount) await this.db.query('UPDATE jobs SET locked_at = NULL, attempts = 0, run_after = now() WHERE id = $1', [job.id]);
      log.debug('job done', { ms: Date.now() - started });
      return 'done';
    } catch (err) {
      const msg = ((err as Error)?.message ?? String(err)).slice(0, 2000);
      if (signal.aborted) {
        // Shutting down: not the job's fault, so the attempt does not count.
        await this.db.query('UPDATE jobs SET locked_at = NULL, attempts = attempts - 1 WHERE id = $1', [job.id]);
        return 'retry';
      }
      if (job.attempts >= MAX_ATTEMPTS) {
        await this.db.query('UPDATE jobs SET locked_at = NULL, last_error = $2 WHERE id = $1', [job.id, msg]);
        log.error('job failed permanently', { err: msg });
        return 'dead';
      }
      const delay = backoffMs(job.attempts, this.o.baseBackoffMs, this.o.maxBackoffMs);
      await this.db.query(
        `UPDATE jobs SET locked_at = NULL, last_error = $2, run_after = now() + make_interval(secs => $3) WHERE id = $1`,
        [job.id, msg, delay / 1000],
      );
      log.warn('job failed; will retry', { err: msg, retry_in_ms: delay });
      return 'retry';
    }
  }

  /**
   * Loop until `signal` aborts; resolves once the in-flight job (if any) has finished. Pauses after a
   * failure: while a service is down, every queued job would otherwise fail within seconds.
   */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let outcome: RunOutcome;
      try {
        outcome = await this.runOnce(signal);
      } catch (err) {
        this.o.log.error('job runner error', { err });
        outcome = 'idle';
      }
      if (outcome !== 'done') await sleep(this.o.pollMs ?? 5_000, signal);
    }
  }
}
