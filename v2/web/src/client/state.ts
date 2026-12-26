// What the desk knows and what it shows. Everything on screen follows from these signals.
import { batch, computed, effect, signal } from '@preact/signals';
import type { Cited, DeskEvent, ErrorCode, EventResponse, EventsResponse, HistoryResponse, LiveMessage, MaprEvent, SearchResponse } from '../types';
import { isFresh } from '../window';
import * as api from './api';
import { byRecent, byWeight, HOUR, ms, num, plural } from './format';
import { countries, countryName, loadPlaces, place, type Place } from './geo';
import type { Flow, Layers, Mark, Mode, Scene } from './map/view';
import type { Callout } from './map/labels';
import { byCountry, matches, parseQuery, targets, type Query } from './query';
import { go, mapPath, route } from './router';
import { kept } from './store';

/* ---------- settings ---------- */

export type Theme = 'system' | 'paper' | 'night';
export const theme = kept<Theme>('look', 'system');
export const mode = kept<Mode>('mode', 'globe');
export const layers = kept<Layers>('layers', { events: true, density: true, flows: true, night: true, labels: true });
export const follow = kept<boolean>('follow', false);
export const layersOpen = kept<boolean>('panel', innerWidth >= 1100);

const phoneQuery = matchMedia('(max-width: 760px)');
export const phone = signal(phoneQuery.matches);
phoneQuery.addEventListener('change', () => (phone.value = phoneQuery.matches));

/* ---------- events ---------- */

export const link = signal<'connecting' | 'live' | 'offline'>('connecting');
export const loaded = signal<'loading' | 'ready' | 'failed'>('loading');

const live = signal<ReadonlyMap<number, DeskEvent>>(new Map());
/** Older events, fetched when a window or a question reaches past 24 hours. */
const past = signal<{ days: number; events: DeskEvent[]; truncated: boolean } | null>(null);
export const pastLoading = signal(false);
/** Events the server's search matched by meaning, for the question with this text. */
const found = signal<{ q: string; events: DeskEvent[] }>({ q: '', events: [] });
export const searching = signal(false);
/** An event opened by link that is in none of the lists. */
const guest = signal<DeskEvent | null>(null);

export const now = signal(Date.now());
setInterval(() => (now.value = Date.now()), 30_000);

export const freshId = signal<number | null>(null);
/** Rows that arrived while the desk was open, to flash once. */
export const arrived = signal<ReadonlySet<number>>(new Set());

type Listener = (events: DeskEvent[], before: ReadonlyMap<number, DeskEvent>) => void;
const listeners = new Set<Listener>();
/** Called with events that are new or changed, and the desk as it was: a watch may match only once a headline is translated. */
export const onChange = (f: Listener) => {
  listeners.add(f);
};

function apply(upsert: DeskEvent[], remove: number[], flash: boolean) {
  const t = Date.now();
  const next = new Map(live.value);
  /** Taken off the desk, not just aged out of its 24 hours: the longer lists drop these too. */
  const gone = new Set<number>();
  for (const id of remove) {
    const e = next.get(id);
    if (e && isFresh(e, t)) gone.add(id);
    next.delete(id);
  }
  const before = live.value;
  const added: DeskEvent[] = [];
  const changed: DeskEvent[] = [];
  for (const e of upsert) {
    const had = before.get(e.id);
    if (!had) added.push(e);
    if (had?.updated_at !== e.updated_at) changed.push(e);
    next.set(e.id, e);
  }
  /** A desk left open for days: what leaves the 24 hours goes on in the longer list. */
  const aged = new Map<number, DeskEvent>();
  for (const [id, e] of next)
    if (!isFresh(e, t)) {
      next.delete(id);
      aged.set(id, e);
    }
  const stay = (e: DeskEvent) => !gone.has(e.id) && !aged.has(e.id);
  batch(() => {
    live.value = next;
    if ((gone.size || aged.size) && past.value) past.value = { ...past.value, events: [...past.value.events.filter(stay), ...aged.values()] };
    if (gone.size) found.value = { ...found.value, events: found.value.events.filter((e) => !gone.has(e.id)) };
    if (flash && added.length) {
      arrived.value = new Set(added.map((e) => e.id));
      freshId.value = added.reduce((a, b) => (ms(b.first_seen) > ms(a.first_seen) ? b : a)).id;
    } else if (freshId.value === null || !next.has(freshId.value)) {
      let top: DeskEvent | null = null;
      for (const e of next.values()) if (!top || ms(e.first_seen) > ms(top.first_seen)) top = e;
      freshId.value = top?.id ?? null;
    }
  });
  if (changed.length) for (const f of listeners) f(changed, before);
  // the open event left the desk: it became part of another one, or it is no longer relevant
  const open = selectedId.peek();
  if (open !== null && remove.includes(open)) loadDetail(open, true);
}

let seq = 0;
/** The latest live messages. A snapshot can be older than some of them; those are put on top of it. */
let recentLive: Array<Extract<LiveMessage, { type: 'events' }>> = [];
async function load() {
  try {
    const body = await api.get<EventsResponse>('/api/events');
    const all = new Map(body.events.map((e) => [e.id, e]));
    seq = body.seq;
    for (const m of recentLive) {
      if (m.seq < body.seq) continue;
      for (const id of m.remove) all.delete(id);
      for (const e of m.upsert) all.set(e.id, e);
      seq = m.seq;
    }
    apply([...all.values()], [...live.value.keys()].filter((id) => !all.has(id)), false);
    loaded.value = 'ready';
  } catch {
    if (loaded.value !== 'ready') loaded.value = 'failed';
  }
}

let socket: WebSocket | null = null;
let wait = 1000;
let onAlert: (m: Extract<LiveMessage, { type: 'alert' }>['alert']) => void = () => {};
let onRemoved: (ids: number[]) => void = () => {};
let onSignedOut = () => {};
export const onLive = (h: { alert: typeof onAlert; removed: typeof onRemoved; signedOut: typeof onSignedOut }) => {
  onAlert = h.alert;
  onRemoved = h.removed;
  onSignedOut = h.signedOut;
};

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live?seq=${seq}`);
  socket = ws;
  let ping: ReturnType<typeof setInterval> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  ws.onopen = () => {
    wait = 1000;
    link.value = 'live';
    if (loaded.value !== 'ready') void load();
    ping = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send('ping');
      // a connection that died without closing never answers
      quiet ??= setTimeout(() => ws.close(), 12_000);
    }, 30_000);
  };
  ws.onmessage = (m) => {
    clearTimeout(quiet);
    quiet = undefined;
    if (typeof m.data !== 'string' || m.data === 'pong') return;
    let msg: LiveMessage;
    try {
      msg = JSON.parse(m.data) as LiveMessage;
    } catch {
      return;
    }
    if (msg.type === 'events') {
      seq = msg.seq;
      recentLive = [...recentLive.slice(-49), msg];
      apply(msg.upsert, msg.remove, true);
      if (msg.remove.length) onRemoved(msg.remove);
    } else if (msg.type === 'reload') {
      // the hub may count from the start again, so what came before cannot be compared
      recentLive = [];
      void load();
    } else if (msg.type === 'alert') onAlert(msg.alert);
  };
  ws.onclose = (e) => {
    clearInterval(ping);
    clearTimeout(quiet);
    if (socket !== ws) return;
    if (e.code === 4001) onSignedOut();
    link.value = 'offline';
    setTimeout(connect, wait * (0.7 + Math.random() * 0.6));
    wait = Math.min(wait * 2, 30_000);
  };
}
/** Open the socket again, after signing in or out changed who it belongs to. */
export function reconnect() {
  const old = socket;
  socket = null;
  old?.close();
  connect();
}

export async function start() {
  await load();
  connect();
}
export const retry = () => {
  loaded.value = 'loading';
  void load();
};

/* ---------- the question and the selection, both from the address ---------- */

const mapRoute = signal<{ q: string; id: number | null }>({ q: '', id: null });
effect(() => {
  const r = route.value;
  if (r.page === 'map') mapRoute.value = { q: r.q, id: r.id === null ? null : Number(r.id) };
});
const text = computed(() => mapRoute.value.q);
/** The city list is in, or will not come. It changes what a question means. */
export const placesReady = signal(false);
let places: Promise<Place[]> | null = null;
/** Fetch the city list, once: when the page is idle, or as soon as a question needs it. */
export const needPlaces = () =>
  (places ??= loadPlaces()
    .catch(() => [])
    .then((all) => {
      placesReady.value = true;
      return all;
    }));
export const query = computed<Query | null>(() => {
  placesReady.value;
  return text.value ? parseQuery(text.value) : null;
});
export const selectedId = computed(() => mapRoute.value.id);
/** A place on the map that holds several events. */
export const spot = signal<string | null>(null);

export function ask(q: string) {
  spot.value = null;
  replay.value = null;
  go(mapPath(null, q.trim()));
}
export function select(id: number | null) {
  if (id !== null) replay.value = replay.value && { ...replay.value, playing: false };
  go(mapPath(id, text.value));
}
/** Back from an event to the place it was picked from, or to the map. */
export function closeEvent() {
  select(null);
}

/* ---------- filters ---------- */

export const HOURS = [1, 6, 24, 168, 720] as const;
export const cats = signal<ReadonlySet<string>>(new Set());
export const sevs = signal<ReadonlySet<number>>(new Set());
export const hours = signal<number>(24);
export const filtered = computed(() => cats.value.size > 0 || sevs.value.size > 0 || hours.value !== 24);

export const windowHours = computed(() => query.value?.hours ?? hours.value);

let wanted = 0;
effect(() => {
  const days = Math.ceil(windowHours.value / 24);
  const have = past.peek();
  wanted = days;
  // a longer list serves a shorter window too, unless events were left out of it
  if (days <= 1 || have?.days === days || (have && have.days > days && !have.truncated)) {
    pastLoading.value = false;
    return;
  }
  pastLoading.value = true;
  api
    .get<HistoryResponse>(`/api/history?days=${days}`)
    .then((r) => {
      // replies can cross; one for another window must not replace the one that is asked for
      if (days === wanted || (days > wanted && !past.value)) past.value = { days, ...r };
    })
    .catch(() => days === wanted && toast('Older events did not load'))
    .finally(() => {
      if (days === wanted) pastLoading.value = false;
    });
});
/** The window holds more events than the server sends, so what is counted here is a minimum. */
const partial = computed(() => windowHours.value > 24 && past.value?.truncated === true);
export const count = (n: number) => `${num(n)}${partial.value && n ? '+' : ''}`;

const attempt = signal(0);
/** The question the search gave no answer to: what is listed for it may not be all there is. */
export const searchFailed = signal<string | null>(null);
export const searchAgain = () => void attempt.value++;

// free words: ask the server's search too, which knows meaning and other languages
effect(() => {
  const q = query.value;
  attempt.value;
  searchFailed.value = null;
  if (!q || !q.words.length) return;
  if (!placesReady.value) {
    // the city list can turn words into a place; until then a search would be made twice
    searching.value = true;
    void needPlaces();
    return () => {
      searching.value = false;
    };
  }
  const ctl = new AbortController();
  const p = new URLSearchParams({ q: q.text, limit: '60', hours: String(Math.max(24, windowHours.value)) });
  const only = targets(q);
  if (only.length) p.set('country', only.join(','));
  if (q.categories.size) p.set('category', [...q.categories].join(','));
  if (q.minSeverity) p.set('min_severity', String(q.minSeverity));
  searching.value = true;
  api
    .get<SearchResponse>(`/api/search?${p}`, ctl.signal)
    .then((r) => (found.value = { q: q.text, events: r.events }))
    .catch(() => {
      if (!ctl.signal.aborted) searchFailed.value = q.text;
    })
    .finally(() => {
      if (!ctl.signal.aborted) searching.value = false;
    });
  return () => {
    ctl.abort();
    searching.value = false;
  };
});

/* ---------- what is shown ---------- */

const pool = computed<DeskEvent[]>(() => {
  const all = new Map<number, DeskEvent>();
  if (windowHours.value > 24) for (const e of past.value?.events ?? []) all.set(e.id, e);
  if (query.value && found.value.q === query.value.text) for (const e of found.value.events) all.set(e.id, e);
  for (const [id, e] of live.value) all.set(id, e);
  return [...all.values()].sort(byRecent);
});

export const liveCount = computed(() => live.value.size);
/** The last 24 hours, whatever the map is asked. */
export const recent = computed(() => [...live.value.values()]);
const inWindow = computed(() => {
  const from = now.value - windowHours.value * HOUR;
  return pool.value.filter((e) => ms(e.last_seen) >= from);
});
/** What the question matches in the window, before the filters. */
const asked = computed(() => {
  const q = query.value;
  if (!q) return inWindow.value;
  const ids = found.value.q === q.text ? new Set(found.value.events.map((e) => e.id)) : undefined;
  return inWindow.value.filter((e) => matches(q, e, now.value, ids));
});
const inSevs = (e: DeskEvent) => !sevs.value.size || sevs.value.has(e.severity ?? 0);
const inCats = (e: DeskEvent) => !cats.value.size || cats.value.has(e.category ?? 'other');
/** Every filter but one, so a filter's own rows keep their counts. */
export const forCats = computed(() => asked.value.filter(inSevs));
export const forSevs = computed(() => asked.value.filter(inCats));
/** Everything on the map: with a question, what does not match stays as a shadow. */
const base = computed(() => inWindow.value.filter((e) => inSevs(e) && inCats(e)));
export const shown = computed(() => (query.value ? forCats.value.filter(inCats) : base.value));
/** Severe and widely reported first. */
export const ranked = computed(() => [...shown.value].sort(byWeight));

export const lookup = (id: number): DeskEvent | undefined =>
  live.value.get(id) ?? pool.value.find((e) => e.id === id) ?? (guest.value?.id === id ? guest.value : undefined);

/* ---------- the chosen event ---------- */

export const detail = signal<{ id: number; event: MaprEvent | null; related: DeskEvent[]; state: 'loading' | 'ready' | 'gone' | 'failed' } | null>(null);
export const selected = computed<DeskEvent | null>(() => {
  const id = selectedId.value;
  if (id === null) return null;
  const d = detail.value;
  return lookup(id) ?? (d?.id === id ? d.event : null) ?? null;
});

type Merged = (was: number, event: DeskEvent) => void;
let merged: Merged = () => {};
/** Called when an event turns out to be part of another one; what is saved here moves along. */
export const onMerged = (f: Merged) => {
  merged = f;
};

const loadDetail = (id: number, quiet: boolean) => {
  if (!quiet) detail.value = { id, event: null, related: [], state: 'loading' };
  api
    .get<EventResponse>(`/api/events/${id}`)
    .then((r) => {
      if (selectedId.value !== id) return;
      const to = r.event.id;
      batch(() => {
        guest.value = r.event;
        detail.value = { id: to, ...r, state: 'ready' };
        if (to === id) return;
        merged(id, r.event);
        // its own address from here on; behind another page only the map's selection moves
        if (route.peek().page === 'map') go(mapPath(to, text.peek()), true);
        else mapRoute.value = { ...mapRoute.peek(), id: to };
      });
    })
    .catch((err: unknown) => {
      if (selectedId.value !== id || quiet) return;
      detail.value = { id, event: null, related: [], state: err instanceof api.ApiFailure && err.status === 404 ? 'gone' : 'failed' };
    });
};
export const retryDetail = () => selectedId.value !== null && loadDetail(selectedId.value, false);
effect(() => {
  const id = selectedId.value;
  if (id === null) detail.value = null;
  // already here when the event that was open became this one
  else if (detail.peek()?.id !== id || detail.peek()?.state !== 'ready') loadDetail(id, false);
});
// the open event got new reports: fetch them without blanking the panel
let seenVersion = '';
effect(() => {
  const id = selectedId.value;
  const e = id === null ? undefined : live.value.get(id);
  const v = e ? `${e.id}:${e.article_count}:${e.source_count}` : '';
  const known = seenVersion.startsWith(`${id}:`);
  if (v && known && v !== seenVersion && detail.peek()?.state === 'ready') loadDetail(id!, true);
  if (v || !known) seenVersion = v;
});

/* ---------- replay ---------- */

export interface Replay {
  t: number;
  playing: boolean;
}
export const replay = signal<Replay | null>(null);
/** The replay crosses the whole window in this long. */
const REPLAY_MS = 24_000;
let ticking = 0;
effect(() => {
  const on = replay.value?.playing === true;
  cancelAnimationFrame(ticking);
  if (!on) return;
  let last = performance.now();
  const step = (at: number) => {
    const r = replay.peek();
    if (!r?.playing) return;
    const end = now.peek();
    const t = r.t + ((at - last) / REPLAY_MS) * windowHours.peek() * HOUR;
    last = at;
    if (t >= end) {
      replay.value = null;
      return;
    }
    replay.value = { t, playing: true };
    ticking = requestAnimationFrame(step);
  };
  ticking = requestAnimationFrame(step);
});
export function play() {
  const r = replay.value;
  if (r?.playing) replay.value = { ...r, playing: false };
  else replay.value = { t: r?.t ?? now.value - windowHours.value * HOUR, playing: true };
}

/** What the lists show: at a replayed moment, only what was known by then. */
const slowT = computed(() => {
  const t = replay.value?.t;
  if (t === undefined) return null;
  const step = (windowHours.value * HOUR) / 96;
  return Math.floor(t / step) * step + step;
});
export const listed = computed(() => {
  const t = slowT.value;
  return t === null ? shown.value : shown.value.filter((e) => ms(e.first_seen) <= t).sort((a, b) => ms(b.first_seen) - ms(a.first_seen));
});

/* ---------- the map ---------- */

export interface Spot {
  key: string;
  name: string;
  at: [number, number];
  country: string | null;
  events: DeskEvent[];
  weight: number;
  sev: number;
}

/** Events at one place share one mark. Events placed only by country gather on the country. */
export const spots = computed(() => {
  const all = new Map<string, Spot>();
  const of = new Map<number, string>();
  const list = [...base.value];
  const sel = selected.value;
  for (const e of sel ? [sel, ...quoted.value] : quoted.value) if (!list.some((x) => x.id === e.id)) list.push(e);
  for (const e of list) {
    const p = place(e);
    const at = p.point ?? (p.country ? countries.get(p.country)?.at : undefined);
    if (!at) continue;
    const key = p.point ? `${at[0].toFixed(1)},${at[1].toFixed(1)}` : `c${p.country}`;
    let s = all.get(key);
    if (!s) all.set(key, (s = { key, name: (p.point && e.place) || countryName(p.country), at, country: p.country, events: [], weight: 0, sev: 0 }));
    s.events.push(e);
    s.weight += Math.max(1, e.source_count);
    s.sev = Math.max(s.sev, e.severity ?? 0);
    of.set(e.id, key);
  }
  return { all, of };
});
export const spotOf = (id: number) => spots.value.of.get(id);

/* ---------- the answer ---------- */

export interface Answer {
  q: string;
  state: 'waiting' | 'writing' | 'done' | 'failed';
  text: string;
  events: Cited[];
  id: string | null;
  error: string | null;
  code: ErrorCode | null;
}
/** Written by answer.ts. */
export const answer = signal<Answer | null>(null);

/** Event ids a text cites as [id], in order. */
export const citedIds = (t: string) => [...new Set([...t.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];

const citedNow = computed(() => citedIds(answer.value?.text ?? '').join());
const told = computed(() => answer.value?.events);
/** What the answer cites from outside the window. The map shows it as well, so that every number in the text has its place. */
const quoted = computed<DeskEvent[]>(() => {
  if (!query.value || !citedNow.value) return [];
  const here = new Set(base.value.map((e) => e.id));
  const copies = new Map((told.value ?? []).map((e) => [e.id, e]));
  return citedNow.value.split(',').flatMap((x) => {
    const id = Number(x);
    const copy = copies.get(id);
    const e = lookup(id) ?? (copy && fromCited(copy));
    return e && !here.has(id) && inSevs(e) && inCats(e) ? [e] : [];
  });
});

const NUMBERED = 8;
/** One numbering for the panel and the map: what the answer cites first, then the top matches. */
export const numbered = computed<Array<{ n: number; id: number; event: DeskEvent | Cited }>>(() => {
  if (!query.value) return [];
  const a = answer.value;
  const byId = new Map((a?.events ?? []).map((e) => [e.id, e]));
  const out: Array<DeskEvent | Cited> = [];
  for (const id of citedIds(a?.text ?? '')) {
    const e = lookup(id) ?? byId.get(id);
    if (e) out.push(e);
  }
  const have = new Set(out.map((e) => e.id));
  for (const e of ranked.value) {
    if (out.length >= NUMBERED) break;
    if (!have.has(e.id)) out.push(e);
  }
  return out.map((event, i) => ({ n: i + 1, id: event.id, event }));
});

export const callouts = computed<Callout[]>(() => {
  const out = new Map<string, Callout>();
  const at = new Map<string, number>();
  for (const { n, event: e } of numbered.value) {
    const key = spots.value.of.get(e.id);
    if (!key) continue;
    const had = out.get(key);
    const nth = (at.get(key) ?? 0) + 1;
    at.set(key, nth);
    if (had) {
      if (nth <= 4) had.n += nth === 4 ? ' …' : ` ${n}`;
      continue;
    }
    const s = spots.value.all.get(key)!;
    out.set(key, {
      key,
      n: String(n),
      name: s.name,
      meta: [plural(e.source_count, 'source'), e.category].filter((x): x is string => !!x),
      title: e.title,
      severe: (e.severity ?? 0) >= 3,
      card: out.size < 4 && selectedId.value === null,
    });
  }
  return [...out.values()];
});

function flowsOf(s: Spot, max: number): Flow[] {
  const codes = [...new Set(s.events.flatMap((e) => e.regions))].filter((r) => r !== s.country && countries.has(r));
  // the list is alphabetical: step through it rather than always drawing from the A countries
  const step = Math.max(1, codes.length / max);
  const out: Flow[] = [];
  for (let i = 0; i < codes.length && out.length < max; i += step) out.push({ key: s.key, from: countries.get(codes[Math.floor(i)]!)!.at, to: s.at });
  return out;
}

const answerTint = computed(() => {
  if (!query.value) return new Map<string, number>();
  const rows = byCountry(shown.value);
  const top = rows[0]?.count ?? 1;
  return new Map(rows.map((r) => [r.a2, 0.25 + 0.75 * (r.count / top) ** 0.7]));
});

export const scene = computed<Scene>(() => {
  const { all, of } = spots.value;
  const q = query.value;
  const sel = selected.value;
  const focus = (sel && of.get(sel.id)) ?? spot.value;
  const time = replay.value?.t ?? null;
  const hits = q ? new Set([...matchedIds.value].map((id) => of.get(id))) : null;
  const span = (windowHours.value * HOUR) / 10;
  const marks: Mark[] = [];
  for (const s of all.values()) {
    let { weight, sev } = s;
    if (hits?.has(s.key)) {
      const mine = s.events.filter((e) => matchedIds.value.has(e.id));
      weight = mine.reduce((n, e) => n + Math.max(1, e.source_count), 0);
      sev = mine.reduce((n, e) => Math.max(n, e.severity ?? 0), 0);
    }
    let glow = 1;
    if (time !== null) {
      glow = 0;
      for (const e of s.events) {
        const a = time - ms(e.first_seen);
        const b = time - ms(e.last_seen);
        if (a < 0) continue;
        // bright as it breaks and while reports still come in, then a low ember
        glow = Math.max(glow, Math.exp(-a / span), b < 0 ? 0.35 : 0, 0.12);
      }
    }
    marks.push({ key: s.key, at: s.at, name: s.name, weight, sev, on: hits ? hits.has(s.key) || s.key === focus : true, glow });
  }
  const chosen = focus ? all.get(focus) : undefined;
  const busiest = [...all.values()].filter((s) => !hits || hits.has(s.key)).sort((a, b) => b.weight - a.weight);
  const one = sel ? { ...(chosen ?? { key: '', at: [0, 0] as [number, number], country: null }), events: [sel] } : chosen;
  const flows = time !== null ? [] : one && chosen ? flowsOf(one as Spot, 40) : busiest.slice(0, q ? 6 : 8).flatMap((s) => flowsOf(s, 3));
  const fresh = !q && time === null && freshId.value !== null ? of.get(freshId.value) ?? null : null;
  return { marks, flows, fresh, focus: focus ?? null, callouts: callouts.value, tint: answerTint.value, asked: !!q, time };
});
/** The question's events, what the answer cites included. */
export const matchedIds = computed(() => new Set([...shown.value, ...quoted.value].map((e) => e.id)));

/** The event a list's pointer rests on, ringed on the map. */
export const pointed = signal<number | null>(null);

/* ---------- toasts ---------- */

export interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
}
export const toasts = signal<Toast[]>([]);
let toastId = 0;
export function toast(message: string, action?: Toast['action']) {
  const t: Toast = { id: ++toastId, text: message, ...(action ? { action } : {}) };
  toasts.value = [...toasts.value.slice(-2), t];
  setTimeout(() => (toasts.value = toasts.value.filter((x) => x.id !== t.id)), action ? 8000 : 4000);
}

export const citedFrom = (e: DeskEvent): Cited => ({
  id: e.id, title: e.title, place: e.place, country: e.country, severity: e.severity, category: e.category, last_seen: e.last_seen, source_count: e.source_count, sources: [],
  lat: e.lat, lon: e.lon, geo_precision: e.geo_precision ?? null,
});
/** The desk's shape of a cited event. */
export const fromCited = (c: Cited): DeskEvent => ({
  ...c, lat: c.lat ?? null, lon: c.lon ?? null, summary: null, first_seen: c.last_seen, updated_at: c.last_seen,
  severity_conf: null, relevant: true, relevance_conf: null, article_count: c.source_count, regions: [],
});
