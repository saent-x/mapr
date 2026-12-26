import { effect } from '@preact/signals';
import { Component, render, type ComponentChildren, type ComponentType } from 'preact';
import './styles/index.css';
import { loadMe, onAlert, unread } from './account';
import { loadBrief } from './answer';
import { announce } from './notify';
import Account from './pages/Account';
import Alerts from './pages/Alerts';
import Reports from './pages/Reports';
import Sources from './pages/Sources';
import Watchlists from './pages/Watchlists';
import { route, startRouter, type Page } from './router';
import { startShared } from './shared';
import { ask, closeEvent, listed, query, replay, select, selected, selectedId, spot, start, theme } from './state';
import { focusAsk } from './ui/Ask';
import { Toasts } from './ui/bits';
import { Nav } from './ui/Nav';
import { Stage } from './ui/Stage';

const PAGES: Record<Exclude<Page, 'map'>, ComponentType> = { watchlists: Watchlists, alerts: Alerts, reports: Reports, sources: Sources, account: Account };

/** A fault in one part leaves a way out instead of a blank page. */
class Guard extends Component<{ children: ComponentChildren }, { failed: boolean }> {
  override state = { failed: false };
  override componentDidCatch(err: unknown) {
    console.error(err);
    this.setState({ failed: true });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main class="d-fault">
        <p>The desk ran into a fault.</p>
        <button type="button" class="m-btn" onClick={() => location.assign('/')}>
          Reload
        </button>
      </main>
    );
  }
}

function App() {
  const page = route.value.page;
  const Other = page === 'map' ? null : PAGES[page];
  return (
    <>
      <Nav />
      <Stage />
      {Other && <Other />}
      <Toasts />
    </>
  );
}

effect(() => {
  document.documentElement.dataset.theme = theme.value;
});

effect(() => {
  const { page } = route.value;
  const what = page === 'map' ? selected.value?.title ?? query.value?.text : page[0]!.toUpperCase() + page.slice(1);
  document.title = `${unread.value ? `(${unread.value}) ` : ''}${what ? `${what} · ` : ''}mapr`;
});
onAlert(announce);

document.addEventListener('keydown', (e) => {
  if (route.value.page !== 'map' || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
  const t = e.target as HTMLElement;
  if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  if (e.key === 'Escape') {
    if (replay.value) replay.value = null;
    else if (selectedId.value !== null) closeEvent();
    else if (spot.value) spot.value = null;
    else if (query.value) ask('');
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    focusAsk.value++;
    return;
  }
  const step = e.key === 'j' ? 1 : e.key === 'k' ? -1 : 0;
  const rows = listed.value;
  if (!step || !rows.length) return;
  e.preventDefault();
  const i = rows.findIndex((x) => x.id === selectedId.value);
  select(rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + step))]!.id);
});

startRouter();
startShared();
render(
  <Guard>
    <App />
  </Guard>,
  document.getElementById('app')!,
);
void start();
void loadMe();
void loadBrief();
