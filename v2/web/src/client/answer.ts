// The written answer to a question: streamed from /api/ask, with its cited events.
import { effect, signal } from '@preact/signals';
import type { Brief, Cited, ErrorCode } from '../types';
import { usage } from './account';
import * as api from './api';
import { followsUp, targets, type Query } from './query';
import { answer, needPlaces, placesReady, query, type Answer } from './state';

let stop: AbortController | null = null;
/** The question the effect below has dealt with. */
let handled = '';

export function cancelAnswer() {
  stop?.abort();
  stop = null;
  handled = query.peek()?.text ?? '';
  const a = answer.peek();
  if (a && (a.state === 'waiting' || a.state === 'writing')) answer.value = a.text ? { ...a, state: 'done' } : null;
}

const EMPTY: Answer = { q: '', state: 'waiting', text: '', events: [], id: null, error: null, code: null };
/** The answer read last, which a follow-up leans on. */
let last: string | null = null;
/** What the latest question leaned on, for when it is asked again. */
let latest: { q: string; after: string | null } = { q: '', after: null };

export async function writeAnswer(q: Query) {
  const after = latest.q === q.text ? latest.after : last && followsUp(q) ? last : null;
  latest = { q: q.text, after };
  last = null;
  cancelAnswer();
  const ctl = new AbortController();
  stop = ctl;
  const set = (change: Partial<Answer>) => {
    if (!ctl.signal.aborted && answer.value) answer.value = { ...answer.value, ...change };
  };
  answer.value = { ...EMPTY, q: q.text };
  try {
    const countries = targets(q);
    await api.ask(
      {
        q: q.text,
        ...(countries.length ? { countries } : {}),
        ...(q.minSeverity ? { min_severity: q.minSeverity } : {}),
        ...(q.hours ? { hours: q.hours } : {}),
        ...(after ? { after } : {}),
      },
      (kind, data) => {
        if (kind === 'sources') set({ events: (data as { events: Cited[] }).events });
        else if (kind === 'delta') set({ state: 'writing', text: (answer.value?.text ?? '') + (data as { text: string }).text });
        else if (kind === 'done') {
          const d = data as { id: string; usage: NonNullable<typeof usage.value> };
          set({ state: 'done', id: d.id });
          last = d.id;
          usage.value = d.usage;
        } else if (kind === 'error') {
          const e = data as { error: string; code: ErrorCode };
          set({ state: 'failed', error: e.error, code: e.code });
        }
      },
      ctl.signal,
    );
    if (answer.value?.state === 'waiting' || answer.value?.state === 'writing') set({ state: answer.value.text ? 'done' : 'failed', error: 'The answer stopped early' });
  } catch (e) {
    if (ctl.signal.aborted) return;
    set({ state: 'failed', error: e instanceof Error ? e.message : 'No answer', code: e instanceof api.ApiFailure ? e.code : null });
  }
}

// a question gets a written answer by itself; a plain place or topic only when asked for
effect(() => {
  const q = query.value;
  const ready = placesReady.value;
  if (q && q.text === handled) return;
  cancelAnswer();
  answer.value = null;
  if (!q?.question) {
    last = null;
    return;
  }
  if (ready) void writeAnswer(q);
  else {
    // "What happened in Jakarta?" is about Indonesia only once the cities are known
    handled = '';
    answer.value = { ...EMPTY, q: q.text };
    void needPlaces();
  }
});

export const brief = signal<Brief | null>(null);
export async function loadBrief() {
  try {
    brief.value = (await api.get<{ brief: Brief | null }>('/api/brief')).brief;
  } catch {
    // no brief today: the feed simply has no Brief tab
  }
}
