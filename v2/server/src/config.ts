import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface Config {
  databaseUrl: string;
  pollConcurrency: number;
  fetchTimeoutMs: number;
  maxBodyBytes: number;
  maxRedirects: number;
  userAgent: string;
  embedderUrl: string;
  /** llama.cpp server that writes headlines and summaries; unset, those jobs wait in the queue. */
  writerUrl: string | undefined;
  cfAccountId: string | undefined;
  cfApiToken: string | undefined;
  embedBatch: number;
  clusterThreshold: number;
  clusterWindowHours: number;
  clusterMaxAgeHours: number;
  triageMaxAgeHours: number;
  dailyNeuronCeiling: number;
  jobPollMs: number;
  httpHost: string;
  httpPort: number;
  apiToken: string | undefined;
  sourcesFile: string;
  /** Commit the image was built from. */
  version: string;
  logLevel: string;
}

type Env = Record<string, string | undefined>;

function readSecret(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const v = readFileSync(file, 'utf8').trim();
    return v.length ? v : undefined;
  } catch {
    return undefined;
  }
}

function num(env: Env, key: string, def: number, min = -Infinity, max = Infinity): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`config: ${key}=${raw} is not a number in [${min}, ${max}]`);
  }
  return n;
}

/** DATABASE_URL wins; otherwise build from PG* parts and the password file. */
export function databaseUrlFrom(env: Env): string {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  const password =
    readSecret(env.PG_PASSWORD_FILE ?? '/run/secrets/pg_password') ?? env.PGPASSWORD;
  if (!password) {
    throw new Error('config: set DATABASE_URL or provide the password in PG_PASSWORD_FILE (/run/secrets/pg_password)');
  }
  const host = env.PGHOST ?? '127.0.0.1';
  const port = env.PGPORT ?? '5433';
  const user = env.PGUSER ?? 'mapr';
  const db = env.PGDATABASE ?? 'mapr';
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(db)}`;
}

export function loadConfig(env: Env = process.env): Config {
  return {
    databaseUrl: databaseUrlFrom(env),
    pollConcurrency: num(env, 'POLL_CONCURRENCY', 16, 1, 128),
    fetchTimeoutMs: num(env, 'FETCH_TIMEOUT_MS', 15_000, 1000),
    maxBodyBytes: num(env, 'MAX_BODY_BYTES', 5 * 1024 * 1024, 1024),
    maxRedirects: num(env, 'MAX_REDIRECTS', 3, 0, 10),
    userAgent:
      env.USER_AGENT ?? 'MAPR/2.0 feed reader (+https://mapr.stbrn.studio)',
    embedderUrl: env.EMBEDDER_URL ?? 'http://127.0.0.1:8788',
    writerUrl: env.WRITER_URL || undefined,
    cfAccountId: env.CF_ACCOUNT_ID || undefined,
    cfApiToken: env.CF_API_TOKEN || readSecret(env.CF_API_TOKEN_FILE),
    embedBatch: num(env, 'EMBED_BATCH', 32, 1, 256),
    clusterThreshold: num(env, 'CLUSTER_THRESHOLD', 0.71, 0, 1),
    clusterWindowHours: num(env, 'CLUSTER_WINDOW_HOURS', 48, 1),
    clusterMaxAgeHours: num(env, 'CLUSTER_MAX_AGE_HOURS', 96, 1),
    triageMaxAgeHours: num(env, 'TRIAGE_MAX_AGE_HOURS', 48, 1),
    dailyNeuronCeiling: num(env, 'DAILY_NEURON_CEILING', 9000, 0),
    jobPollMs: num(env, 'JOB_POLL_MS', 5000, 100),
    httpHost: env.HTTP_HOST ?? '127.0.0.1',
    httpPort: num(env, 'HTTP_PORT', 8787, 0, 65535),
    apiToken: env.API_TOKEN || readSecret(env.API_TOKEN_FILE),
    sourcesFile: env.SOURCES_FILE ?? path.resolve(process.cwd(), '../sources/sources.json'),
    version: env.GIT_COMMIT || 'dev',
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}
