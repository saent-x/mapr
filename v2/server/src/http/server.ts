// The private API the Worker calls through the tunnel. Everything under /v1 needs the bearer token.

import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pendingBacklog } from '../cluster/pipeline.js';
import type { Db } from '../db.js';
import type { Embedder } from '../embed/client.js';
import type { BudgetGate } from '../jobs/budget.js';
import type { Logger } from '../log.js';
import {
  changedEvents,
  decodeCursor,
  encodeCursor,
  eventDetail,
  eventHistory,
  listSources,
  pipelineStatus,
  searchEvents,
  setPinned,
  type EventFilter,
} from './events.js';

export interface ApiOptions {
  db: Db;
  embedder: Embedder;
  budget: BudgetGate;
  apiToken: string | undefined;
  /** Commit the running code was built from. */
  version: string;
  log: Logger;
}

const HOUR = 3_600_000;

/** A client error with its status; anything else thrown is a 500. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(json),
  });
  res.end(json);
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export function authorized(header: string | undefined, token: string | undefined): boolean {
  if (!token) return false; // no token configured: /v1 stays closed
  const m = header?.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  return timingSafeEqual(digest(m[1]!.trim()), digest(token));
}

function int(q: URLSearchParams, name: string, def: number, min: number, max: number): number {
  const raw = q.get(name);
  if (raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new HttpError(400, `${name} must be an integer of at least ${min}`);
  return Math.min(n, max);
}

function date(q: URLSearchParams, name: string): Date | null {
  const raw = q.get(name);
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${name} must be an ISO 8601 timestamp`);
  return d;
}

const list = (q: URLSearchParams, name: string) => (q.get(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);

const filter = (q: URLSearchParams): EventFilter => ({
  countries: list(q, 'country').map((c) => c.toUpperCase()),
  categories: list(q, 'category').map((c) => c.toLowerCase()),
  minSeverity: q.get('min_severity') ? int(q, 'min_severity', 1, 1, 4) : null,
  since: date(q, 'since'),
  until: date(q, 'until'),
  changedSince: date(q, 'changed_since'),
});

async function route(o: ApiOptions, method: string, url: URL): Promise<{ status: number; body?: unknown }> {
  const q = url.searchParams;
  const [, , resource, id, ...rest] = url.pathname.split('/');
  if (rest.length) throw new HttpError(404, 'not found');
  if (id !== undefined && !/^\d{1,15}$/.test(id)) throw new HttpError(404, 'not found');

  if (resource === 'pins' && id && (method === 'PUT' || method === 'DELETE')) {
    if (!(await setPinned(o.db, Number(id), method === 'PUT')) && method === 'PUT') throw new HttpError(404, 'no such event');
    return { status: 204 };
  }
  if (method !== 'GET') throw new HttpError(405, 'method not allowed');
  if (resource === 'events' && id) {
    const e = await eventDetail(o.db, Number(id));
    if (!e) throw new HttpError(404, 'no such event');
    return { status: 200, body: e };
  }
  if (id !== undefined) throw new HttpError(404, 'not found');

  switch (resource) {
    case 'events': {
      // First call: ?since=<ISO> (default 24h ago). Then keep passing ?after=<next> until more is false.
      const raw = q.get('after');
      const after = raw ? decodeCursor(raw) : { at: (date(q, 'since') ?? new Date(Date.now() - 24 * HOUR)).toISOString(), id: 0 };
      if (!after) throw new HttpError(400, 'after must be a cursor from a previous response');
      const limit = int(q, 'limit', 100, 1, 500);
      const { events, next } = await changedEvents(o.db, after, limit);
      return { status: 200, body: { count: events.length, next: encodeCursor(next), more: events.length === limit, events } };
    }
    case 'search': {
      const query = (q.get('q') ?? '').trim().slice(0, 500);
      const p = { ...filter(q), q: query, limit: int(q, 'limit', 30, 1, 100), sources: int(q, 'sources', 0, 0, 6) };
      return { status: 200, body: { events: await searchEvents(o.db, o.embedder, p) } };
    }
    case 'history': {
      const f = filter(q);
      f.since ??= new Date(Date.now() - 7 * 24 * HOUR);
      return { status: 200, body: await eventHistory(o.db, f, int(q, 'limit', 5000, 1, 5000)) };
    }
    case 'sources':
      return { status: 200, body: { sources: await listSources(o.db) } };
    case 'status': {
      const [s, pending, ai] = await Promise.all([pipelineStatus(o.db), pendingBacklog(o.db), o.budget.check()]);
      return {
        status: 200,
        body: {
          version: o.version,
          uptime_s: Math.round(process.uptime()),
          ...s,
          unclustered: { articles: pending.count, oldest_min: pending.oldestMin },
          ai: { neurons_used: Math.round(ai.used), neurons_ceiling: ai.ceiling, spent: !ai.open && !ai.paced },
        },
      };
    }
    default:
      throw new HttpError(404, 'not found');
  }
}

export function createApiServer(o: ApiOptions): http.Server {
  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    // A request line such as "GET //" has a path but is no URL.
    const url = URL.parse(req.url ?? '/', 'http://localhost');
    if (!url) return send(res, 400, { error: 'bad request' });
    try {
      if (url.pathname === '/healthz') {
        const ok = await o.db.query('SELECT 1').then(() => true, () => false);
        return send(res, ok ? 200 : 503, { ok });
      }
      if (!url.pathname.startsWith('/v1/')) return send(res, 404, { error: 'not found' });
      if (!o.apiToken) return send(res, 503, { error: 'API_TOKEN not configured' });
      if (!authorized(req.headers.authorization, o.apiToken)) {
        res.setHeader('www-authenticate', 'Bearer');
        return send(res, 401, { error: 'unauthorized' });
      }
      const r = await route(o, req.method ?? 'GET', url);
      send(res, r.status, r.body);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      o.log.error('http handler error', { path: url.pathname, err });
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    } finally {
      o.log.debug('http', { method: req.method, path: url.pathname, status: res.statusCode, ms: Date.now() - started });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}
