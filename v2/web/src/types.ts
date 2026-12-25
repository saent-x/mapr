// Shapes shared by the Worker and the desk page. The contract is v2/web/API.md.

export type Severity = 1 | 2 | 3 | 4;

export interface EventSource {
  source_id?: number;
  source: string;
  region: string | null;
  url: string;
  title: string | null;
  published_at: string | null;
  span: string | null;
}

/** An event in a list, a live message or a search result: everything the map draws, without its sources. */
export interface DeskEvent {
  id: number;
  title: string;
  /** The outlet's own headline, when `title` is a translation or a rewrite. */
  title_original?: string | null;
  summary: string | null;
  first_seen: string;
  last_seen: string;
  updated_at: string;
  severity: Severity | null;
  severity_conf: number | null;
  relevant: boolean | null;
  relevance_conf: number | null;
  category: string | null;
  place: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
  /** How exact lat/lon is: a city, a region (admin1, region, water), the country, or only the outlet's country (source). */
  geo_precision?: 'city' | 'admin1' | 'region' | 'water' | 'country' | 'source' | null;
  source_count: number;
  article_count: number;
  /** Distinct countries the outlets report from. */
  regions: string[];
}

/** One event in full: GET /api/events/:id, and what the ingest server sends on /v1/events. */
export interface MaprEvent extends DeskEvent {
  facts: Record<string, unknown> | null;
  triaged_at: string | null;
  pinned: boolean;
  sources: EventSource[];
}

/** Two events turned out to be one story: `id` became part of `into`. */
export interface Merge {
  id: number;
  into: number;
}

export type ScoredEvent = DeskEvent & { score: number };

/** An event as an answer, a brief or a report cites it. Kept with the text, so it outlives the event. */
export interface Cited {
  id: number;
  title: string;
  place: string | null;
  country: string | null;
  severity: Severity | null;
  category: string | null;
  last_seen: string;
  source_count: number;
  sources: Array<Omit<EventSource, 'source_id'>>;
  /** Where the map puts it. Missing on what was stored before 2026-12-26. */
  lat?: number | null;
  lon?: number | null;
  geo_precision?: DeskEvent['geo_precision'];
}

/** GET /api/events */
export interface EventsResponse {
  /** Pass to /live?seq= to receive everything after this list. */
  seq: number;
  written_at: string | null;
  events: DeskEvent[];
}

/** GET /api/events/:id */
export interface EventResponse {
  event: MaprEvent;
  related: DeskEvent[];
}

/** GET /api/history */
export interface HistoryResponse {
  events: DeskEvent[];
  truncated: boolean;
}

/** GET /api/search */
export interface SearchResponse {
  events: ScoredEvent[];
}

export interface SourceInfo {
  id: number;
  name: string;
  region: string | null;
  category: string | null;
  url: string;
  enabled: boolean;
  last_ok_at: string | null;
  articles_24h: number;
  events_24h: number;
  status: 'ok' | 'slow' | 'down' | 'off';
}

/** Messages on /live. */
export type LiveMessage =
  | { type: 'events'; seq: number; upsert: DeskEvent[]; remove: number[] }
  /** The socket's `seq` is older than what the hub still holds: fetch /api/events again. */
  | { type: 'reload' }
  | { type: 'alert'; alert: Alert };

export type ErrorCode = 'invalid' | 'signed_out' | 'forbidden' | 'not_found' | 'rate_limited' | 'quota' | 'ai_paused' | 'upstream' | 'internal';

export interface ApiError {
  error: string;
  code: ErrorCode;
}

/* ---------- ask ---------- */

export interface AskRequest {
  q: string;
  countries?: string[];
  min_severity?: number;
  hours?: number;
  /** The answer this question follows up on. */
  after?: string;
}

export interface Usage {
  asks_used: number;
  asks_limit: number;
  /** Next 00:00 UTC. */
  resets_at: string;
}

/** Events on the POST /api/ask stream, by SSE event name. */
export interface AskEvents {
  sources: { events: Cited[] };
  delta: { text: string };
  done: { id: string; event_ids: number[]; usage: Usage };
  error: ApiError;
}

export interface Brief {
  day: string;
  title: string;
  text: string;
  events: Cited[];
  created_at: string;
}

/* ---------- accounts ---------- */

export interface User {
  id: string;
  name: string;
  created_at: string;
}

export interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

/** GET /api/me */
export interface MeResponse {
  user: User | null;
  passkeys?: Passkey[];
  unread_alerts: number;
  usage: Usage;
}

export interface WatchInput {
  name: string;
  /** What was typed. */
  query: string;
  /** The words left after the parser took out places, categories and severity; '' if none. */
  text: string;
  countries: string[];
  categories: string[];
  min_severity: number;
  notify: boolean;
}

export interface Watch extends WatchInput {
  id: string;
  created_at: string;
  last_match_at: string | null;
}

export interface Alert {
  id: string;
  watch_id: string;
  watch_name: string;
  event: DeskEvent;
  created_at: string;
  read_at: string | null;
}

/** What a push notification carries to the service worker. */
export interface PushMessage {
  title: string;
  body: string;
  /** Path to open. */
  url: string;
  /** A later notification with the same tag takes its place. */
  tag: string;
}

export interface SavedEvent {
  event: DeskEvent;
  note: string;
  created_at: string;
}

export interface ReportSummary {
  id: string;
  title: string;
  question: string;
  created_at: string;
}

export interface Report extends ReportSummary {
  text: string;
  events: Cited[];
}
