// Watches, alerts, saved events, reports and sign-in. Signed out, the first three live in this
// browser and work the same; signing in moves them to the account.
import { computed, signal } from '@preact/signals';
import type { Alert, Cited, DeskEvent, MeResponse, Passkey, Report, ReportSummary, SavedEvent, Usage, User, Watch } from '../types';
import * as api from './api';
import { fullDate, ms, plural, title as cap } from './format';
import { byCountry, matches, parseQuery, targets, type Query } from './query';
import { citedFrom, count, needPlaces, onChange, onLive, onMerged, reconnect, toast } from './state';
import { kept } from './store';

export const me = signal<User | null>(null);
export const passkeys = signal<Passkey[]>([]);
export const usage = signal<Usage | null>(null);
/** Whether the account service answered at all; pages say so instead of showing dead buttons. */
export const accounts = signal<'loading' | 'ready' | 'off'>('loading');

const localWatches = kept<Watch[]>('watches', []);
const localAlerts = kept<Alert[]>('alerts', []);
const localSaved = kept<SavedEvent[]>('saved', []);
const localReports = kept<Report[]>('reports', []);
const myWatches = signal<Watch[]>([]);
const myAlerts = signal<Alert[]>([]);
const mySaved = signal<SavedEvent[]>([]);
const myReports = signal<ReportSummary[]>([]);

export const watches = computed(() => (me.value ? myWatches.value : localWatches.value));
export const alerts = computed(() => (me.value ? myAlerts.value : localAlerts.value));
export const saved = computed(() => (me.value ? mySaved.value : localSaved.value));
export const reports = computed<ReportSummary[]>(() => [...(me.value ? myReports.value : []), ...localReports.value].sort((a, b) => ms(b.created_at) - ms(a.created_at)));
export const unread = computed(() => alerts.value.filter((a) => !a.read_at).length);

const uid = () => `local-${crypto.randomUUID()}`;
const oops = (err: unknown, what: string) => toast(err instanceof api.ApiFailure && err.status < 500 && err.code !== 'not_found' ? cap(err.message) : what);

/* ---------- session ---------- */

async function pull() {
  const [w, a, s, r] = await Promise.all([
    api.get<{ watches: Watch[] }>('/api/watches'),
    api.get<{ alerts: Alert[] }>('/api/alerts'),
    api.get<{ saved: SavedEvent[] }>('/api/saved'),
    api.get<{ reports: ReportSummary[] }>('/api/reports'),
  ]);
  myWatches.value = w.watches;
  myAlerts.value = a.alerts;
  mySaved.value = s.saved;
  myReports.value = r.reports;
}

export async function loadMe() {
  try {
    const r = await api.get<MeResponse>('/api/me');
    usage.value = r.usage;
    passkeys.value = r.passkeys ?? [];
    if (r.user && strays()) await moveIn();
    const left = strays();
    if (r.user) await pull();
    me.value = r.user;
    accounts.value = 'ready';
    if (!r.user || strays() <= left) return;
    // watched or saved here while the lists were on their way
    await moveIn();
    await pull();
  } catch {
    if (accounts.value === 'loading') accounts.value = 'off';
  }
}

const strays = () => localWatches.value.length + localSaved.value.length;
/** Hand what this browser kept to the account: at sign-in, and when something was kept before the page knew who is here. */
async function moveIn() {
  const [w, s] = [localWatches.value, localSaved.value];
  await Promise.allSettled([
    ...w.map(({ id: _i, created_at: _c, last_match_at: _l, ...input }) => api.post('/api/watches', input)),
    ...s.map((x) => api.put(`/api/saved/${x.event.id}`, x.note ? { note: x.note } : undefined)),
  ]).then((done) => {
    // keep what did not arrive, and what was added meanwhile
    const moved = new Set<Watch | SavedEvent>([...w, ...s].filter((_, i) => done[i]!.status === 'fulfilled'));
    localWatches.value = localWatches.value.filter((x) => !moved.has(x));
    localSaved.value = localSaved.value.filter((x) => !moved.has(x));
  });
  localAlerts.value = [];
}

export const canPasskey = typeof PublicKeyCredential !== 'undefined' && 'parseCreationOptionsFromJSON' in PublicKeyCredential;

/** The one-time code from sign-up or recovery, shown until dismissed. */
export const recoveryCode = signal<string | null>(null);

async function entered(code?: string) {
  recoveryCode.value = code ?? null;
  await loadMe();
  reconnect();
}
/** Closing the browser's own dialog is not an error. */
const cancelled = (e: unknown) => e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');

export async function register(name: string): Promise<string | null> {
  try {
    const adding = me.value !== null;
    const opts = await api.post<PublicKeyCredentialCreationOptionsJSON>('/api/auth/register/options', { name });
    const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(opts) });
    const r = await api.post<{ user: User; recovery_code?: string }>('/api/auth/register/verify', { credential: (credential as PublicKeyCredential).toJSON() });
    if (adding) await loadMe();
    else await entered(r.recovery_code);
    return null;
  } catch (e) {
    return cancelled(e) ? null : e instanceof Error ? e.message : 'Sign-up failed';
  }
}
export async function signIn(): Promise<string | null> {
  try {
    const opts = await api.post<PublicKeyCredentialRequestOptionsJSON>('/api/auth/login/options');
    const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(opts) });
    await api.post('/api/auth/login/verify', { credential: (credential as PublicKeyCredential).toJSON() });
    await entered();
    return null;
  } catch (e) {
    return cancelled(e) ? null : e instanceof Error ? e.message : 'Sign-in failed';
  }
}
export async function recover(code: string): Promise<string | null> {
  try {
    const r = await api.post<{ user: User; recovery_code: string }>('/api/auth/recover', { code });
    await entered(r.recovery_code);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'That code did not work';
  }
}
function forget() {
  me.value = null;
  passkeys.value = [];
  myWatches.value = [];
  myAlerts.value = [];
  mySaved.value = [];
  myReports.value = [];
  void loadMe(); // the day's answer count is this browser's own again
}
export async function newRecoveryCode() {
  try {
    recoveryCode.value = (await api.post<{ recovery_code: string }>('/api/me/recovery-code')).recovery_code;
  } catch (e) {
    oops(e, 'No new code was made');
  }
}
export async function signOut(everywhere = false) {
  try {
    await api.post(`/api/auth/logout${everywhere ? '?all=1' : ''}`);
    forget();
    reconnect();
  } catch (e) {
    oops(e, 'Sign-out failed');
  }
}
export async function rename(name: string) {
  try {
    await api.patch('/api/me', { name });
    if (me.value) me.value = { ...me.value, name };
  } catch (e) {
    oops(e, 'The name was not saved');
  }
}
export async function renamePasskey(id: string, name: string) {
  try {
    await api.patch(`/api/me/passkeys/${encodeURIComponent(id)}`, { name });
    passkeys.value = passkeys.value.map((p) => (p.id === id ? { ...p, name } : p));
  } catch (e) {
    oops(e, 'The name was not saved');
  }
}
export async function removePasskey(id: string) {
  try {
    await api.del(`/api/me/passkeys/${encodeURIComponent(id)}`);
    passkeys.value = passkeys.value.filter((p) => p.id !== id);
  } catch (e) {
    oops(e, 'The passkey was not removed');
  }
}
export async function deleteAccount(): Promise<boolean> {
  try {
    await api.del('/api/me');
    forget();
    reconnect();
    return true;
  } catch (e) {
    oops(e, 'The account was not deleted');
    return false;
  }
}

/* ---------- watches ---------- */

const inputOf = (q: Query, name: string, notify: boolean) => ({
  name,
  query: q.text,
  text: q.words.join(' '),
  countries: watchCountries(q),
  categories: [...q.categories],
  min_severity: q.minSeverity,
  notify,
});
/** The server matches countries only: a region becomes its countries, a city its country and name. */
function watchCountries(q: Query): string[] {
  if (q.place) return [q.place.a2];
  if (!q.region) return [...q.countries];
  return targets(q);
}

export const watchFor = (text: string) => watches.value.find((w) => w.query.toLowerCase() === text.trim().toLowerCase());

export async function addWatch(text: string): Promise<void> {
  const q = parseQuery(text);
  if (!q.text || watchFor(q.text)) return;
  const input = inputOf(q, cap(q.text), true);
  if (!input.text && q.place) input.text = q.place.name;
  if (!me.value) {
    localWatches.value = [{ ...input, id: uid(), created_at: new Date().toISOString(), last_match_at: null }, ...localWatches.value];
  } else {
    try {
      const { watch } = await api.post<{ watch: Watch }>('/api/watches', input);
      myWatches.value = [watch, ...myWatches.value];
    } catch (e) {
      return oops(e, 'The watch was not added');
    }
  }
  toast(`Watching ${q.text}`, { label: 'Undo', run: () => void removeWatch(watchFor(q.text)?.id ?? '') });
}
export async function editWatch(id: string, change: Partial<Pick<Watch, 'name' | 'notify' | 'min_severity'>>) {
  const edit = (all: Watch[]) => all.map((w) => (w.id === id ? { ...w, ...change } : w));
  if (!me.value) localWatches.value = edit(localWatches.value);
  else {
    const before = myWatches.value;
    myWatches.value = edit(before);
    try {
      await api.patch(`/api/watches/${id}`, change);
    } catch (e) {
      myWatches.value = before;
      oops(e, 'The change was not saved');
    }
  }
}
export async function removeWatch(id: string) {
  if (!me.value) localWatches.value = localWatches.value.filter((w) => w.id !== id);
  else {
    const before = myWatches.value;
    myWatches.value = before.filter((w) => w.id !== id);
    try {
      await api.del(`/api/watches/${id}`);
    } catch (e) {
      myWatches.value = before;
      oops(e, 'The watch was not removed');
    }
  }
}
export const watchMatches = (w: Watch, events: DeskEvent[], now: number) => {
  const q = parseQuery(w.query);
  if (w.min_severity > q.minSeverity) q.minSeverity = w.min_severity;
  return events.filter((e) => matches(q, e, now));
};

/* ---------- alerts ---------- */

type Told = (a: Alert) => void;
let tell: Told = () => {};
/** notify.ts shows alerts outside the page. */
export const onAlert = (f: Told) => {
  tell = f;
};

/** Signed out, this browser does the matching the server otherwise does. */
async function match(events: DeskEvent[], before: ReadonlyMap<number, DeskEvent>) {
  if (me.value || !localWatches.value.length) return;
  // a watch on a city is only words until the city list is in
  await needPlaces();
  if (me.value) return;
  const have = new Set(localAlerts.value.map((a) => `${a.watch_id}:${a.event.id}`));
  const t = Date.now();
  const add: Alert[] = [];
  for (const w of localWatches.value) {
    if (!w.notify) continue;
    const since = ms(w.created_at);
    const matched = new Set(watchMatches(w, events.flatMap((e) => before.get(e.id) ?? []), t).map((e) => e.id));
    const hits = watchMatches(w, events, t).filter((e) => ms(e.first_seen) > since && !matched.has(e.id) && !have.has(`${w.id}:${e.id}`));
    for (const event of hits) add.push({ id: uid(), watch_id: w.id, watch_name: w.name, event, created_at: new Date().toISOString(), read_at: null });
    if (hits.length) localWatches.value = localWatches.value.map((x) => (x.id === w.id ? { ...x, last_match_at: new Date().toISOString() } : x));
  }
  if (!add.length) return;
  localAlerts.value = [...add, ...localAlerts.value].slice(0, 200);
  add.slice(0, 3).forEach(tell);
}
onChange((events, before) => void match(events, before));
let rereading: ReturnType<typeof setTimeout> | undefined;
onLive({
  alert: (a) => {
    if (!me.value) return;
    myAlerts.value = [a, ...myAlerts.value.filter((x) => x.id !== a.id)];
    tell(a);
  },
  removed: (ids) => {
    if (!me.value || !mySaved.value.some((s) => ids.includes(s.event.id))) return;
    // when events merge, the server joins their saves and notes just after the desk hears of it
    clearTimeout(rereading);
    rereading = setTimeout(async () => {
      const now = await api.get<{ saved: SavedEvent[] }>('/api/saved').catch(() => null);
      if (now && me.value) mySaved.value = now.saved;
    }, 2000);
  },
  signedOut: () => {
    if (!me.value) return;
    forget();
    toast('Signed out');
  },
});

export async function markRead(ids: string[] | 'all') {
  const t = new Date().toISOString();
  const edit = (all: Alert[]) => all.map((a) => (!a.read_at && (ids === 'all' || ids.includes(a.id)) ? { ...a, read_at: t } : a));
  if (!me.value) localAlerts.value = edit(localAlerts.value);
  else {
    myAlerts.value = edit(myAlerts.value);
    await api.post('/api/alerts/read', ids === 'all' ? { all: true } : { ids }).catch((e: unknown) => oops(e, 'Alerts were not marked read'));
  }
}
/* ---------- saved events ---------- */

export const isSaved = (id: number) => saved.value.some((s) => s.event.id === id);
/** An event became part of another: its save goes there, with its note. The server does the same for an account. */
onMerged((was, event) => {
  const edit = (all: SavedEvent[]): SavedEvent[] => {
    const old = all.find((s) => s.event.id === was);
    if (!old) return all;
    const both = all.find((s) => s.event.id === event.id);
    if (!both) return all.map((s) => (s === old ? { ...s, event } : s));
    const note = [both.note, old.note].filter(Boolean).join('\n');
    return all.filter((s) => s !== old).map((s) => (s === both ? { ...s, note } : s));
  };
  localSaved.value = edit(localSaved.value);
  mySaved.value = edit(mySaved.value);
});
export const noteOn = (id: number) => saved.value.find((s) => s.event.id === id)?.note ?? '';
export async function setNote(id: number, note: string) {
  const edit = (all: SavedEvent[]) => all.map((s) => (s.event.id === id ? { ...s, note } : s));
  if (!me.value) {
    localSaved.value = edit(localSaved.value);
    return;
  }
  const before = mySaved.value;
  mySaved.value = edit(before);
  try {
    await api.put(`/api/saved/${id}`, { note });
  } catch (e) {
    mySaved.value = before;
    oops(e, 'The note was not saved');
  }
}
export async function toggleSaved(event: DeskEvent, note = '') {
  const had = saved.value.find((s) => s.event.id === event.id);
  const edit = (all: SavedEvent[]): SavedEvent[] => (had ? all.filter((s) => s.event.id !== event.id) : [{ event, note, created_at: new Date().toISOString() }, ...all]);
  if (had?.note) toast('Removed with its note', { label: 'Undo', run: () => void toggleSaved(event, had.note) });
  if (!me.value) localSaved.value = edit(localSaved.value);
  else {
    const before = mySaved.value;
    mySaved.value = edit(before);
    try {
      await (had ? api.del(`/api/saved/${event.id}`) : api.put(`/api/saved/${event.id}`, note ? { note } : undefined));
    } catch (e) {
      mySaved.value = before;
      oops(e, 'The event was not saved');
    }
  }
}

/* ---------- reports ---------- */

export async function loadReport(id: string): Promise<Report | null> {
  const local = localReports.value.find((r) => r.id === id);
  if (local) return local;
  return (await api.get<{ report: Report }>(`/api/reports/${encodeURIComponent(id)}`)).report;
}

/** Keep an answer as a report. Without an answer from the server, the matching events are the report. */
export async function makeReport(q: Query, events: DeskEvent[], answer: { id: string; text: string; events: Cited[] } | null): Promise<string | null> {
  if (me.value && answer) {
    try {
      const { report } = await api.post<{ report: Report }>('/api/reports', { answer_id: answer.id, title: cap(q.text) });
      myReports.value = [report, ...myReports.value];
      return report.id;
    } catch (e) {
      oops(e, 'The report was not made');
      return null;
    }
  }
  const rows = byCountry(events);
  const high = events.filter((e) => (e.severity ?? 0) >= 3).length;
  const plain = `${count(events.length)} ${events.length === 1 ? 'event' : 'events'} in ${plural(rows.length, 'country', 'countries')} by ${fullDate(Date.now())}, ${high} rated high or critical.`;
  const report: Report = { id: uid(), title: cap(q.text), question: q.text, created_at: new Date().toISOString(), text: answer?.text ?? plain, events: answer?.events ?? events.slice(0, 30).map(citedFrom) };
  localReports.value = [report, ...localReports.value].slice(0, 50);
  return report.id;
}
export async function removeReport(id: string) {
  if (id.startsWith('local-')) {
    localReports.value = localReports.value.filter((r) => r.id !== id);
    return;
  }
  const before = myReports.value;
  myReports.value = before.filter((r) => r.id !== id);
  try {
    await api.del(`/api/reports/${encodeURIComponent(id)}`);
  } catch (e) {
    myReports.value = before;
    oops(e, 'The report was not deleted');
  }
}

export const localCount = computed(() => localWatches.value.length + localSaved.value.length + localReports.value.length);
export function clearLocal() {
  localWatches.value = [];
  localAlerts.value = [];
  localSaved.value = [];
  localReports.value = [];
}
