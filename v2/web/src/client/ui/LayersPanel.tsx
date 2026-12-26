import type { Signal } from '@preact/signals';
import type { JSX } from 'preact';
import type { DeskEvent } from '../../types';
import { buckets, HOUR, ms, title } from '../format';
import type { Layer } from '../map/view';
import { CATEGORIES, SEVERITIES, spanLabel } from '../query';
import { cats, count, filtered, follow, forCats, forSevs, hours, HOURS, layers, layersOpen, now, pastLoading, phone, query, sevs, windowHours } from '../state';
import { clearFilters } from './Feed';

const flip = <T,>(s: Signal<ReadonlySet<T>>, v: T) => {
  const next = new Set(s.value);
  if (!next.delete(v)) next.add(v);
  s.value = next;
};

/** New events over the window as a line, so each category shows which way it is going. */
function Spark({ events }: { events: DeskEvent[] }) {
  const v = buckets(events.map((e) => ms(e.first_seen)), 16, (windowHours.value * HOUR) / 16, now.value);
  const max = Math.max(1, ...v);
  return (
    <svg class="m-spark" viewBox="0 0 60 14" aria-hidden="true">
      <polyline points={v.map((n, i) => `${(i * 4).toFixed(1)},${(13 - (n / max) * 11).toFixed(1)}`).join(' ')} />
    </svg>
  );
}

const GLYPHS: Record<Layer | 'follow', [string, JSX.Element]> = {
  events: ['Events', <><path d="M7 15V6" /><circle class="fill" cx="7" cy="5" r="2.5" /><path d="M15 15v-4" /><circle class="fill" cx="15" cy="10" r="2" /></>],
  density: ['Density', <>{[[4, 9, 1], [8, 5, 1.6], [8, 9, 2.4], [8, 13, 1.6], [12.5, 5, 1.6], [12.5, 9, 2.8], [12.5, 13, 1.6], [17, 9, 1.2]].map(([x, y, r]) => <circle key={`${x}${y}`} class="fill" cx={x} cy={y} r={r} />)}</>],
  flows: ['Reported from', <><path d="M3 14Q10 0 17 14" /><circle class="fill" cx="17" cy="14" r="2" /></>],
  night: ['Night', <><circle class="ink" cx="10" cy="9" r="6" /><path class="ink-fill" d="M10 3a6 6 0 0 1 0 12Z" /></>],
  labels: ['Names', <path class="ink" d="M4 14 9 4l5 10M6 11h6" />],
  follow: ['Follow new', <><circle class="flash" cx="10" cy="9" r="5.5" /><circle class="fill" cx="10" cy="9" r="2" /></>],
};

export function LayersPanel() {
  const open = layersOpen.value || phone.value;
  const byCat = new Map<string, DeskEvent[]>();
  for (const e of forCats.value) {
    const c = e.category ?? 'other';
    byCat.set(c, [...(byCat.get(c) ?? []), e]);
  }
  const rows = CATEGORIES.map((c) => [c, byCat.get(c) ?? []] as const).filter(([c, e]) => e.length || cats.value.has(c)).sort((a, b) => b[1].length - a[1].length);
  const bySev = [0, 0, 0, 0, 0];
  for (const e of forSevs.value) bySev[e.severity ?? 0]!++;
  const locked = query.value?.hours ?? null;
  return (
    <section class={`m-panel m-layers${open ? '' : ' is-closed'}`} aria-label="Layers">
      {!phone.value && (
        <div class="m-panel__head">
          <h2>Layers</h2>
          <span class="m-actions">
            {open && filtered.value && (
              <button type="button" class="m-link" onClick={clearFilters}>
                Reset
              </button>
            )}
            <button type="button" class="m-link" aria-expanded={open} onClick={() => (layersOpen.value = !layersOpen.value)}>
              {open ? 'Hide' : 'Show'}
            </button>
          </span>
        </div>
      )}
      {open && (
        <>
          <div class="m-seg m-seg--fill" role="group" aria-label="Window">
            {HOURS.map((h) => (
              <button key={h} type="button" class="m-chip" aria-pressed={(locked ?? hours.value) === h} disabled={locked !== null} onClick={() => (hours.value = h)}>
                {pastLoading.value && h === windowHours.value ? <i class="m-busy" /> : spanLabel(h)}
              </button>
            ))}
          </div>
          {rows.length > 0 && (
            <div class="m-rows" role="group" aria-label="Category">
              {rows.map(([c, events]) => (
                <button key={c} type="button" class="m-rowbtn" aria-pressed={cats.value.has(c)} data-dim={cats.value.size > 0 && !cats.value.has(c) ? '' : undefined} onClick={() => flip(cats, c)}>
                  <span>{title(c)}</span>
                  <Spark events={events} />
                  <b>{count(events.length)}</b>
                </button>
              ))}
            </div>
          )}
          <div class="m-rows" role="group" aria-label="Severity">
            {[4, 3, 2, 1, 0].map((s) =>
              s === 0 && !bySev[0] ? null : (
                <button key={s} type="button" class="m-rowbtn" aria-pressed={sevs.value.has(s)} data-dim={sevs.value.size > 0 && !sevs.value.has(s) ? '' : undefined} onClick={() => flip(sevs, s)}>
                  <span class={`m-sev is-${['none', 'low', 'elevated', 'high', 'critical'][s]}`}>{SEVERITIES[s]}</span>
                  <i class="m-meter">
                    {bySev[s]! > 0 && <i style={{ width: `${(bySev[s]! / Math.max(1, ...bySev)) * 100}%` }} />}
                  </i>
                  <b>{count(bySev[s]!)}</b>
                </button>
              ),
            )}
          </div>
          <div class="m-toggles" role="group" aria-label="Map">
            {(Object.keys(GLYPHS) as Array<Layer | 'follow'>).map((k) => {
              const on = k === 'follow' ? follow.value : layers.value[k];
              return (
                <button key={k} type="button" aria-pressed={on} onClick={() => (k === 'follow' ? (follow.value = !on) : (layers.value = { ...layers.value, [k]: !on }))}>
                  <svg viewBox="0 0 20 18" aria-hidden="true">
                    {GLYPHS[k][1]}
                  </svg>
                  {GLYPHS[k][0]}
                </button>
              );
            })}
          </div>
          {phone.value && filtered.value && (
            <button type="button" class="m-btn m-btn--wide" onClick={clearFilters}>
              Reset
            </button>
          )}
        </>
      )}
    </section>
  );
}
