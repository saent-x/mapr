// Pages by path, and what the map shows in the query string, so any view can be linked and gone back to.
import { computed, signal } from '@preact/signals';

export type Page = 'map' | 'watchlists' | 'alerts' | 'reports' | 'sources' | 'account';
export interface Route {
  page: Page;
  /** /e/:id, /reports/:id */
  id: string | null;
  q: string;
}

const PAGES: Page[] = ['watchlists', 'alerts', 'reports', 'sources', 'account'];

export function parseUrl(url: URL): Route {
  const [a, b] = url.pathname.split('/').filter(Boolean);
  const q = url.searchParams.get('q')?.trim() ?? '';
  if (a === 'e' && b && /^\d+$/.test(b)) return { page: 'map', id: b, q };
  const page = PAGES.find((p) => p === a);
  return page ? { page, id: b ?? null, q } : { page: 'map', id: null, q };
}

const here = signal(new URL(location.href));
export const route = computed(() => parseUrl(here.value));

export function go(path: string, replace = false) {
  const url = new URL(path, location.origin);
  if (url.href === here.value.href) return;
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  here.value = url;
}

export const mapPath = (id: number | null, q: string) => `${id === null ? '/' : `/e/${id}`}${q ? `?q=${encodeURIComponent(q)}` : ''}`;

export function startRouter() {
  addEventListener('popstate', () => (here.value = new URL(location.href)));
  // plain links stay in the page
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element).closest?.('a');
    if (!a || a.target || a.hasAttribute('download') || a.origin !== location.origin || a.pathname.startsWith('/api/')) return;
    e.preventDefault();
    go(a.pathname + a.search);
  });
}
