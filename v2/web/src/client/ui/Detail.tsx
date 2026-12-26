import { useState } from 'preact/hooks';
import type { DeskEvent, EventSource, MaprEvent } from '../../types';
import { isSaved, toggleSaved } from '../account';
import { ago, buckets, coord, HOUR, isSocial, ms, num, safeUrl, title, when } from '../format';
import { countries, countryName, place } from '../geo';
import { ask, closeEvent, detail, now, retryDetail, selected, spot, spots, toast } from '../state';
import { Bars, copy, EventRow, Facts, Severity, whereIs } from './bits';
import { IconButton } from './icons';
import { Note } from './Note';

const FIRST = 8;

export function Detail() {
  const e = selected.value;
  const d = detail.value;
  if (!e)
    return (
      <article class="m-card" aria-busy={d?.state === 'loading'}>
        <div class="m-panel__head">
          <span />
          <IconButton quiet icon="close" label="Close" onClick={closeEvent} />
        </div>
        {d?.state === 'gone' ? <p class="m-empty">This event is no longer kept.</p> : d?.state === 'failed' ? <Failed /> : <Ghost />}
      </article>
    );
  const full = d?.event?.id === e.id ? d.event : null;
  return <Event key={e.id} e={full ? { ...full, ...e } : e} full={full} related={full ? d!.related : []} failed={d?.state === 'failed'} />;
}

const Ghost = () => (
  <div class="m-ghost is-text" role="status" aria-label="Loading">
    <i />
    <i />
    <i />
  </div>
);
const Failed = () => (
  <div class="m-empty">
    <p>The reports did not load.</p>
    <button type="button" class="m-btn" onClick={retryDetail}>
      Try again
    </button>
  </div>
);

function Event({ e, full, related, failed }: { e: DeskEvent; full: MaprEvent | null; related: DeskEvent[]; failed: boolean }) {
  const p = place(e);
  const kept = isSaved(e.id);
  const country = countryName(p.country);
  const share = async () => {
    const url = `${location.origin}/e/${e.id}`;
    if (navigator.share && matchMedia('(pointer: coarse)').matches) await navigator.share({ title: e.title, url }).catch(() => {});
    else toast((await copy(url)) ? 'Link copied' : url);
  };
  return (
    <article class="m-card" aria-labelledby="event-title">
      <div class="m-panel__head">
        <Severity level={e.severity} />
        <span class="m-actions">
          <IconButton quiet icon="save" label={kept ? 'Remove from saved' : 'Save'} pressed={kept} onClick={() => void toggleSaved(e)} />
          <IconButton quiet icon="share" label="Share" onClick={() => void share()} />
          <IconButton quiet icon="close" label="Close" onClick={closeEvent} />
        </span>
      </div>
      <div>
        <h2 id="event-title" dir="auto">
          {e.title}
        </h2>
        {e.title_original && e.title_original !== e.title && (
          <p class="m-original" dir="auto">
            {e.title_original}
          </p>
        )}
        <Facts class="m-meta" block items={[whereIs(e), p.point && coord(p.point), e.category && title(e.category)]} />
      </div>
      {kept && <Note key={e.id} id={e.id} title={e.title} />}
      {e.summary && <p dir="auto">{e.summary}</p>}
      <dl class="m-stats">
        <div>
          <dt>{e.source_count === 1 ? 'source' : 'sources'}</dt>
          <dd>{num(e.source_count)}</dd>
        </div>
        <div>
          <dt>{e.article_count === 1 ? 'report' : 'reports'}</dt>
          <dd>{num(e.article_count)}</dd>
        </div>
        <div>
          <dt>first seen</dt>
          <dd title={when(e.first_seen, 0)}>{ago(e.first_seen, now.value)}</dd>
        </div>
        <div>
          <dt>last report</dt>
          <dd title={when(e.last_seen, 0)}>{ago(e.last_seen, now.value)}</dd>
        </div>
      </dl>
      {full ? <Reports e={full} /> : failed ? <Failed /> : <Ghost />}
      {related.length > 0 && (
        <section class="m-block">
          <h3>Related</h3>
          <ol>
            {related.map((r) => (
              <li key={r.id}>
                <EventRow e={r} />
              </li>
            ))}
          </ol>
        </section>
      )}
      {country && (
        <button type="button" class="m-btn m-btn--wide" onClick={() => ask(country)}>
          All events in {country}
        </button>
      )}
    </article>
  );
}

function Reports({ e }: { e: MaprEvent }) {
  const [all, setAll] = useState(false);
  const sources = [...e.sources].sort((a, b) => ms(b.published_at) - ms(a.published_at));
  const times = sources.map((s) => ms(s.published_at)).filter(Boolean);
  const from = Math.min(...times);
  // from the oldest report kept to now in 24 steps, at least a day
  const span = Math.max(24 * HOUR, now.value - from);
  const outlets = new Set(sources.map((s) => s.source));
  const social = sources.filter(isSocial).length;
  const regions = new Map<string, number>();
  for (const s of sources) {
    const r = s.region?.toUpperCase();
    if (r && countries.has(r)) regions.set(r, (regions.get(r) ?? 0) + 1);
  }
  const origins = [...regions].sort((a, b) => b[1] - a[1]);
  const people = names(e.facts?.people);
  const orgs = names(e.facts?.orgs);
  const other = Object.entries(e.facts ?? {}).filter(([k, v]) => k !== 'people' && k !== 'orgs' && v !== null && v !== '' && typeof v !== 'object');
  return (
    <>
      {times.length > 1 && (
        <section class="m-block">
          <h3>Reports over time</h3>
          <Bars values={buckets(times, 24, span / 24, now.value)} live height={44} label={`Reports since ${when(now.value - span, 0)} UTC`} />
          <div class="m-axis">
            <span>{when(now.value - span, now.value)}</span>
            <span>now</span>
          </div>
        </section>
      )}
      {(people.length > 0 || orgs.length > 0) && (
        <section class="m-block">
          <h3>Named</h3>
          <div class="m-seg">
            {[...people, ...orgs].map((n) => (
              <button key={n} type="button" class="m-chip" title={n} onClick={() => ask(n)}>
                <span class="m-chip__text">{n}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {other.length > 0 && (
        <dl class="m-facts">
          {other.map(([k, v]) => (
            <div key={k}>
              <dt>{k.replace(/_/g, ' ')}</dt>
              <dd>{String(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {origins.length > 0 && (
        <section class="m-block">
          <h3>Reported from</h3>
          <div class="m-origins">
            {origins.slice(0, 12).map(([a2, n]) => (
              <span key={a2}>
                {countryName(a2)} <b>{n}</b>
              </span>
            ))}
            {origins.length > 12 && <span>+{origins.length - 12}</span>}
          </div>
        </section>
      )}
      <section class="m-block">
        <h3>
          {num(outlets.size)} {outlets.size === 1 ? 'outlet' : 'outlets'}
          {social > 0 && <span class="m-tag">{social} unverified</span>}
        </h3>
        <ol class="m-reports">
          {sources.slice(0, all ? undefined : FIRST).map((s, i) => (
            <li key={`${s.url}${i}`}>
              <ReportRow s={s} />
            </li>
          ))}
        </ol>
        {!all && sources.length > FIRST && (
          <button type="button" class="m-btn m-btn--wide" onClick={() => setAll(true)}>
            {num(sources.length - FIRST)} more
          </button>
        )}
      </section>
    </>
  );
}

/** facts.people and facts.orgs are lists of names. */
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '').slice(0, 8) : []);

function ReportRow({ s }: { s: EventSource }) {
  const url = safeUrl(s.url);
  const body = (
    <>
      <span class="m-report__from">
        <span>{s.source}</span>
        {isSocial(s) && <span class="m-tag">Unverified</span>}
        <time dateTime={s.published_at ?? undefined}>{when(s.published_at, now.value)}</time>
      </span>
      <strong dir="auto">{s.title || s.source}</strong>
      {s.span && s.span !== s.title && <q dir="auto">{s.span}</q>}
    </>
  );
  return url ? (
    <a class="m-report" href={url} target="_blank" rel="noopener noreferrer">
      {body}
    </a>
  ) : (
    <div class="m-report">{body}</div>
  );
}

/** Several events at one place. */
export function SpotPanel() {
  const s = spot.value ? spots.value.all.get(spot.value) : undefined;
  if (!s) return null;
  const events = [...s.events].sort((a, b) => (b.severity ?? 0) - (a.severity ?? 0) || b.source_count - a.source_count);
  const country = countryName(s.country);
  return (
    <section class="m-card" aria-label={s.name}>
      <div class="m-panel__head">
        <h2>{[s.name, country !== s.name && country].filter(Boolean).join(', ')}</h2>
        <IconButton quiet icon="close" label="Close" onClick={() => (spot.value = null)} />
      </div>
      <ol>
        {events.map((e) => (
          <li key={e.id}>
            <EventRow e={e} />
          </li>
        ))}
      </ol>
    </section>
  );
}
