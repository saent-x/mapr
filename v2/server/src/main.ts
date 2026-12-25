import path from 'node:path';
import { EventIndex } from './cluster/index.js';
import { clusterPending, pendingBacklog } from './cluster/pipeline.js';
import { loadConfig } from './config.js';
import { applyMigrations, createPool } from './db.js';
import { HttpEmbedder } from './embed/client.js';
import { HttpGeocoder } from './geo/client.js';
import { createApiServer } from './http/server.js';
import { pollDue } from './ingest/poller.js';
import { BudgetGate } from './jobs/budget.js';
import { geocodeHandler } from './jobs/geocode.js';
import { dropAgedJobs } from './jobs/queue.js';
import { refillQueue } from './jobs/refill.js';
import { JobRunner, type JobHandler } from './jobs/runner.js';
import { WRITE_MAX_AGE_HOURS, writeHandler } from './jobs/write.js';
import { log, setLogLevel } from './log.js';
import { setBlockedHosts } from './net/ssrf.js';
import { seedFromFile } from './seed.js';
import { ClefTriager } from './triage/clef.js';
import { triageHandler } from './triage/jobs.js';
import { Prior } from './triage/prior.js';
import { sleep } from './util/pool.js';
import { LlamaWriter } from './write/writer.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SHUTDOWN_GRACE_MS = 25_000;
const STALL_MIN = 60;

/** Run `fn` now and then every `intervalMs` (measured start to start, never overlapping). */
async function every(name: string, intervalMs: number, signal: AbortSignal, fn: () => Promise<void>): Promise<void> {
  while (!signal.aborted) {
    const t0 = Date.now();
    try {
      await fn();
    } catch (err) {
      log.error(`${name} failed`, { err });
    }
    await sleep(Math.max(1_000, intervalMs - (Date.now() - t0)), signal);
  }
}

async function main() {
  const cfg = loadConfig();
  setLogLevel(cfg.logLevel);
  if (process.env.BLOCKED_HOSTS !== undefined) setBlockedHosts(process.env.BLOCKED_HOSTS.split(','));

  const db = createPool(cfg.databaseUrl, 12);
  await db.query('SELECT 1');
  await applyMigrations(db, process.env.MIGRATIONS_DIR ?? path.resolve(process.cwd(), '../db/migrations'), log);
  await seedFromFile(db, cfg.sourcesFile, log);

  const ac = new AbortController();
  const { signal } = ac;
  const embedder = new HttpEmbedder({ url: cfg.embedderUrl, batchSize: cfg.embedBatch });
  // Paced with a one-hour head start, so triage runs all day on fresh events.
  const budget = new BudgetGate(db, cfg.dailyNeuronCeiling, HOUR);

  // The API answers from here on; the steps below can take a minute on a full database.
  const server = createApiServer({ db, embedder, budget, apiToken: cfg.apiToken, version: cfg.version, log: log.child({ task: 'http' }) });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.httpPort, cfg.httpHost, () => resolve());
  });
  if (!cfg.apiToken) log.warn('API_TOKEN not set: /v1/* answers 503');

  const prior = new Prior();
  const priorLog = log.child({ task: 'prior' });
  let trainedAt = (await prior.load(db))?.getTime() ?? 0;
  const train = async () => {
    if (Date.now() - trainedAt < 20 * HOUR) return;
    await prior.train(db, priorLog);
    trainedAt = Date.now();
  };
  await train().catch((err) => priorLog.error('training failed', { err }));

  const index = await EventIndex.load(db, {
    threshold: cfg.clusterThreshold,
    windowHours: cfg.clusterWindowHours,
    maxAgeHours: cfg.clusterMaxAgeHours,
  });
  const refilled = await refillQueue(db, prior, cfg.triageMaxAgeHours);

  // One lane per kind of work, so that none waits for another. A kind without its model or credentials
  // has no lane: its jobs stay in the queue until there is one, never dropped or run by a stub.
  const lane = (handler: JobHandler, gate?: BudgetGate) =>
    new JobRunner(db, { handler, log: log.child({ task: 'jobs' }), pollMs: cfg.jobPollMs, ...(gate ? { budget: gate } : {}) }).run(signal);
  const lanes = [lane(geocodeHandler(db, new HttpGeocoder(cfg.embedderUrl)))];
  if (cfg.cfAccountId && cfg.cfApiToken) {
    const triager = new ClefTriager(db, { accountId: cfg.cfAccountId, apiToken: cfg.cfApiToken });
    lanes.push(lane(triageHandler(db, triager, cfg.triageMaxAgeHours), budget));
  } else {
    log.warn('no Workers AI credentials: triage jobs wait in the queue');
  }
  if (cfg.writerUrl) lanes.push(lane(writeHandler(db, new LlamaWriter(cfg.writerUrl))));
  else log.warn('WRITER_URL not set: headlines and summaries wait in the queue');

  log.info('ingestor started', {
    version: cfg.version,
    http: `${cfg.httpHost}:${cfg.httpPort}`,
    active_events: index.size,
    jobs_refilled: refilled,
  });

  const loops = [
    ...lanes,
    // Articles left pending while the embedder was away are picked up by the next round.
    every('poll', MINUTE, signal, async () => {
      await pollDue({
        db,
        signal,
        log: log.child({ task: 'poll' }),
        cfg: {
          concurrency: cfg.pollConcurrency,
          timeoutMs: cfg.fetchTimeoutMs,
          maxBodyBytes: cfg.maxBodyBytes,
          maxRedirects: cfg.maxRedirects,
          userAgent: cfg.userAgent,
        },
      });
      await clusterPending({ db, embedder, index, prior, embedBatch: cfg.embedBatch, log: log.child({ task: 'cluster' }), signal });
    }),
    // Separate loop so it still fires when clustering itself hangs. Healthy backlog clears within minutes.
    every('stall check', 10 * MINUTE, signal, async () => {
      const b = await pendingBacklog(db);
      if (b.oldestMin > STALL_MIN) {
        log.error('clustering stalled: articles are not being embedded; check the embedder', { pending: b.count, oldest_min: b.oldestMin });
      }
    }),
    every('hourly upkeep', HOUR, signal, async () => {
      const t0 = Date.now();
      await db.query('SELECT mapr_retention()');
      const aged = (await dropAgedJobs(db, 'triage', cfg.triageMaxAgeHours)) + (await dropAgedJobs(db, 'write', WRITE_MAX_AGE_HOURS));
      log.info('retention done', { ms: Date.now() - t0, aged_jobs: aged });
      await train();
    }),
  ];

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal: sig });
    ac.abort();
    server.close();
    server.closeIdleConnections();
    const timer = setTimeout(() => {
      log.warn('shutdown grace period over; exiting');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    await Promise.allSettled(loops);
    await db.end().catch(() => {});
    clearTimeout(timer);
    log.info('stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error('unhandled rejection', { err }));
}

main().catch((err) => {
  log.error('fatal', { err });
  process.exit(1);
});
