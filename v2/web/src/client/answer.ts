// The written answer to a question: streamed from /api/ask, with its cited events.
import { effect, signal } from '@preact/signals';
import type { Brief, Cited, ErrorCode } from '../types';
import { usage } from './account';
import * as api from './api';
import type { Query } from './query';
import { answer, query, type Answer } from './state';

let stop: AbortController | null = null;

export function cancelAnswer() {
  stop?.abort();
  stop = null;
  const a = answer.value;
  if (a && (a.state === 'waiting' || a.state === 'writing')) answer.value = a.text ? { ...a, state: 'done' } : null;
}

export async function writeAnswer(q: Query) {
  const after = answer.value?.state === 'done' ? answer.value.id : null;
  cancelAnswer();
  const ctl = new AbortController();
  stop = ctl;
  const set = (change: Partial<Answer>) => {
    if (!ctl.signal.aborted && answer.value) answer.value = { ...answer.value, ...change };
  };
  answer.value = { q: q.text, state: 'waiting', text: '', events: [], id: null, error: null, code: null };
  try {
    const countries = [...q.countries, ...(q.place ? [q.place.a2] : [])];
    await api.ask(
      {
        q: q.text,
        ...(countries.length && !q.region ? { countries } : {}),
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
  if (!q) {
    cancelAnswer();
    answer.value = null;
    return;
  }
  if (answer.peek()?.q === q.text) return;
  if (q.question) void writeAnswer(q);
  else {
    cancelAnswer();
    answer.value = null;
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
