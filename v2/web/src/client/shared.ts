// How the map is shown goes in the address too, so a shared link or a reload opens the same view.
// Only what differs from the default is written: ?view=flat, ?span=7d, ?list=top.
import { effect } from '@preact/signals';
import { go, route } from './router';
import { HOURS, hours, mode } from './state';
import { tab } from './ui/Feed';

const SPANS: Record<string, number> = { '1h': 1, '6h': 6, '24h': 24, '7d': 168, '30d': 720 };
const spanOf = (h: number) => Object.keys(SPANS).find((k) => SPANS[k] === h);

export function startShared() {
  const p = new URL(location.href).searchParams;
  const view = p.get('view');
  if (view === 'flat' || view === 'globe') mode.value = view;
  const span = SPANS[p.get('span') ?? ''];
  if (span && (HOURS as readonly number[]).includes(span)) hours.value = span;
  const list = p.get('list');
  if (list === 'top' || list === 'brief') tab.value = list;

  effect(() => {
    const r = route.value;
    if (r.page !== 'map') return;
    const url = new URL(location.href);
    const want: Record<string, string | null> = {
      view: mode.value === 'flat' ? 'flat' : null,
      span: hours.value === 24 ? null : (spanOf(hours.value) ?? null),
      list: tab.value === 'latest' ? null : tab.value,
    };
    let changed = false;
    for (const [k, v] of Object.entries(want)) {
      if (url.searchParams.get(k) === v) continue;
      if (v === null) url.searchParams.delete(k);
      else url.searchParams.set(k, v);
      changed = true;
    }
    if (changed) go(url.pathname + url.search + url.hash, true);
  });
}
