// Client for the ingest server's private API, through the tunnel. The contract is v2/web/API.md, part A.
import type { EventSource, HistoryResponse, MaprEvent, ScoredEvent, DeskEvent, SourceInfo } from './types';
import { regionsOf } from './window';

export interface EventsPage {
  count: number;
  /** Opaque cursor to pass back as `after`. */
  next: string;
  more: boolean;
  events: ChangedEvent[];
}

/** `merged_into`: this event became part of another and is gone from every other answer. */
export type ChangedEvent = MaprEvent & { merged_into?: number | null };

export type PageQuery = { since: string } | { after: string };

export interface SearchQuery {
  /** Empty: the filters alone, newest first. */
  q: string;
  countries?: string[];
  categories?: string[];
  minSeverity?: number;
  since?: number;
  /** Only events that changed after this time. */
  changedSince?: number;
  limit?: number;
  /** Attach up to this many sources, from distinct outlets. */
  sources?: number;
}

export type SearchHit = ScoredEvent & { sources?: EventSource[] };

export class IngestError extends Error {
  override name = 'IngestError';
  constructor(
    message: string,
    /** 0 when the server could not be reached. */
    readonly status: number,
  ) {
    super(message);
  }
}

export class Ingest {
  constructor(
    private readonly base: string,
    private readonly token: string,
  ) {}

  async events(q: PageQuery, limit: number): Promise<EventsPage> {
    const page = await this.get<EventsPage>('/v1/events', { ...q, limit }, 20_000);
    // This endpoint leaves the regions to us.
    return { ...page, events: page.events.map((e) => ({ ...e, regions: e.regions ?? regionsOf(e.sources) })) };
  }

  event(id: number): Promise<{ event: MaprEvent; related: DeskEvent[] }> {
    return this.get(`/v1/events/${id}`, {});
  }

  search(q: SearchQuery): Promise<{ events: SearchHit[] }> {
    return this.get('/v1/search', {
      q: q.q,
      country: q.countries?.join(','),
      category: q.categories?.join(','),
      min_severity: q.minSeverity || undefined,
      since: q.since === undefined ? undefined : new Date(q.since).toISOString(),
      changed_since: q.changedSince === undefined ? undefined : new Date(q.changedSince).toISOString(),
      limit: q.limit,
      sources: q.sources,
    });
  }

  history(since: number, minSeverity: number, limit: number): Promise<HistoryResponse> {
    return this.get('/v1/history', { since: new Date(since).toISOString(), min_severity: minSeverity || undefined, limit }, 15_000);
  }

  sources(): Promise<{ sources: SourceInfo[] }> {
    return this.get('/v1/sources', {});
  }

  /** Keep an event past the 30-day retention, or let it go. */
  async pin(id: number, on: boolean): Promise<void> {
    const res = await this.call(on ? 'PUT' : 'DELETE', `/v1/pins/${id}`, {}, 8_000);
    await res.body?.cancel();
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined>, timeoutMs = 8_000): Promise<T> {
    const res = await this.call('GET', path, params, timeoutMs);
    try {
      return await res.json<T>();
    } catch (err) {
      throw new IngestError(`ingest ${path}: ${(err as Error).message}`, 0);
    }
  }

  private async call(method: string, path: string, params: Record<string, string | number | undefined>, timeoutMs: number): Promise<Response> {
    const url = new URL(path, this.base);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new IngestError(`ingest ${path}: ${(err as Error).message}`, 0);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new IngestError(`ingest ${path}: HTTP ${res.status}`, res.status);
    }
    return res;
  }
}
