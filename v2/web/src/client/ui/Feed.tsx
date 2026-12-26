import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { brief } from '../answer';
import { byWeight, day, ms } from '../format';
import { count, filtered, liveCount, hours, cats, sevs, listed, loaded, pastLoading, replay, retry, selectedId } from '../state';
import { CitedText, EventRow } from './bits';

type Tab = 'latest' | 'top' | 'brief';
export const tab = signal<Tab>('latest');
const STEP = 60;
const room = signal(STEP);

export const clearFilters = () => {
  cats.value = new Set();
  sevs.value = new Set();
  hours.value = 24;
};

export function Feed() {
  const list = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const t = tab.value === 'brief' && !brief.value ? 'latest' : tab.value;
  const all = t === 'top' ? [...listed.value].sort(byWeight) : listed.value;
  const rows = all.slice(0, room.value);

  useEffect(() => {
    const io = new IntersectionObserver((e) => e[0]!.isIntersecting && (room.value += STEP), { root: list.current, rootMargin: '400px' });
    if (end.current) io.observe(end.current);
    return () => io.disconnect();
  }, [t, rows.length < all.length]);

  const pick = (k: Tab) => {
    tab.value = k;
    room.value = STEP;
    list.current?.scrollTo(0, 0);
  };
  return (
    <section class="m-feed" aria-label="Events">
      <div class="m-panel__head">
        <span class="m-views" role="group" aria-label="Order">
          {(['latest', 'top', ...(brief.value ? ['brief'] : [])] as Tab[]).map((k) => (
            <button key={k} type="button" class="m-link" aria-pressed={t === k} onClick={() => pick(k)}>
              {k === 'latest' ? 'Latest' : k === 'top' ? 'Top' : 'Brief'}
            </button>
          ))}
        </span>
        {/* the top bar already counts every event; say how many only when this list holds fewer */}
        <span class="m-readout">{t === 'brief' ? day(ms(`${brief.value!.day}T00:00:00Z`)) : all.length !== liveCount.value && count(all.length)}</span>
      </div>
      <div class="m-feed__list" ref={list}>
        {t === 'brief' ? <BriefText /> : rows.length ? (
          <ol>
            {rows.map((e) => (
              <li key={e.id}>
                <EventRow e={e} current={e.id === selectedId.value} time={replay.value ? 'first' : 'last'} />
              </li>
            ))}
          </ol>
        ) : (
          <Nothing />
        )}
        {rows.length < all.length && t !== 'brief' && <div ref={end} class="m-feed__end" />}
      </div>
    </section>
  );
}

function Nothing() {
  if (loaded.value === 'loading' || pastLoading.value)
    return (
      <div class="m-ghost" role="status" aria-label="Loading">
        {Array.from({ length: 8 }, (_, i) => (
          <i key={i} />
        ))}
      </div>
    );
  if (loaded.value === 'failed')
    return (
      <div class="m-empty">
        <p>Events did not load.</p>
        <button type="button" class="m-btn" onClick={retry}>
          Try again
        </button>
      </div>
    );
  return (
    <div class="m-empty">
      <p>No events match.</p>
      {filtered.value && (
        <button type="button" class="m-btn" onClick={clearFilters}>
          Clear filters
        </button>
      )}
    </div>
  );
}

function BriefText() {
  const b = brief.value!;
  const order = [...new Set([...b.text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
  const num = (id: number) => order.indexOf(id) + 1 || undefined;
  return (
    <article class="m-prose m-feed__brief">
      <h3 dir="auto">{b.title}</h3>
      <CitedText text={b.text} number={num} />
      <ol>
        {order.map((id) => {
          const e = b.events.find((x) => x.id === id);
          return e && (
            <li key={id}>
              <EventRow e={e} n={num(id)} />
            </li>
          );
        })}
      </ol>
    </article>
  );
}
