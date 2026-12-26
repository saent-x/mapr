import { signal } from '@preact/signals';
import { useState } from 'preact/hooks';
import { addWatch, makeReport, removeWatch, watchFor } from '../account';
import { cancelAnswer, writeAnswer } from '../answer';
import { download, fileName, toCsv, toGeoJson } from '../export';
import { num } from '../format';
import { byCountry, without, type Part, type Query } from '../query';
import { go } from '../router';
import { answer, ask, count, filtered, numbered, pastLoading, query, ranked, searchAgain, searchFailed, searching, selectedId, shown } from '../state';
import { CitedText, EventRow, Menu } from './bits';
import { clearFilters } from './Feed';
import { Icon, IconButton } from './icons';

const more = signal<{ q: string; n: number }>({ q: '', n: 0 });

/** Ask the same thing of one country only. */
export function narrowTo(q: Query, country: string): string {
  let text = q.text;
  for (const p of q.parts) if (p.kind === 'country' || p.kind === 'region' || p.kind === 'place') text = without({ ...q, text }, p);
  return `${text.replace(/\?\s*$/, '').trim()} ${text ? 'in ' : ''}${country}`.trim();
}

export function AnswerPanel() {
  const q = query.value;
  const [exporting, setExporting] = useState(false);
  if (!q) return null;
  const hits = shown.value;
  const rows = byCountry(hits);
  const high = hits.filter((e) => (e.severity ?? 0) >= 3).length;
  const a = answer.value;
  const watch = watchFor(q.text);
  const nums = new Map(numbered.value.map((x) => [x.id, x.n]));
  const extra = more.value.q === q.text ? more.value.n : 0;
  const rest = ranked.value.filter((e) => !nums.has(e.id));
  const busy = searching.value || pastLoading.value;
  const failed = searchFailed.value === q.text;

  const report = async () => {
    const id = await makeReport(q, ranked.value, a?.state === 'done' && a.id ? { id: a.id, text: a.text, events: a.events } : null);
    if (id) go(`/reports/${id}`);
  };
  return (
    <section class="m-answer" aria-label="Answer">
      <div class="m-panel__head">
        <h2 dir="auto">{q.text}</h2>
        <span class="m-actions">
          <IconButton quiet icon="watch" label={watch ? 'Stop watching' : 'Watch'} pressed={!!watch} onClick={() => void (watch ? removeWatch(watch.id) : addWatch(q.text))} />
          <IconButton quiet icon="report" label="Make a report" onClick={() => void report()} disabled={!hits.length} />
          <span class="m-nav__menu">
            <button type="button" class="m-btn m-btn--icon m-btn--quiet" aria-label="Export" title="Export" aria-expanded={exporting} aria-controls="export" disabled={!hits.length} onClick={() => setExporting(!exporting)}>
              <Icon name="export" />
            </button>
            <Menu id="export" label="Export" open={exporting} onClose={() => setExporting(false)}>
              <button type="button" onClick={() => download(fileName(q.text, 'csv'), 'text/csv', toCsv(ranked.value))}>CSV</button>
              <button type="button" onClick={() => download(fileName(q.text, 'geojson'), 'application/geo+json', toGeoJson(ranked.value))}>GeoJSON</button>
            </Menu>
          </span>
          <IconButton quiet icon="close" label="Clear" onClick={() => ask('')} />
        </span>
      </div>
      {q.parts.length > 0 && (
        <div class="m-seg" role="group" aria-label="Understood as">
          {q.parts.map((p: Part) => (
            <button key={p.kind + p.label} type="button" class="m-chip is-part" aria-label={`Remove ${p.label}`} onClick={() => ask(without(q, p))}>
              {p.label}
              <span aria-hidden="true">×</span>
            </button>
          ))}
        </div>
      )}
      <p class="m-tally" role="status">
        {hits.length > 0 && (
          <>
            <span><b>{count(hits.length)}</b> {hits.length === 1 ? 'event' : 'events'}</span>
            <span><b>{num(rows.length)}</b> {rows.length === 1 ? 'country' : 'countries'}</span>
            <span class={high ? 'is-high' : ''}><b>{count(high)}</b> high</span>
          </>
        )}
        {busy && <i class="m-busy" aria-label="Searching" />}
        {failed && (
          <span class="m-tally__failed">
            The search did not answer.{' '}
            <button type="button" class="m-link" onClick={searchAgain}>
              Try again
            </button>
          </span>
        )}
      </p>
      <Written q={q} nums={nums} />
      {rows.length > 1 && (
        <div class="m-countries">
          {rows.slice(0, 6).map((r) => (
            <button key={r.a2} type="button" onClick={() => ask(narrowTo(q, r.name))}>
              <span>{r.name}</span>
              <i style={{ width: `${(r.count / rows[0]!.count) * 100}%` }}>
                <i style={{ width: `${(r.high / r.count) * 100}%` }} />
              </i>
              <span>{count(r.count)}</span>
            </button>
          ))}
        </div>
      )}
      {numbered.value.length > 0 ? (
        <ol class="m-results">
          {numbered.value.map(({ n, id, event }) => (
            <li key={id}>
              <EventRow e={event} n={n} current={id === selectedId.value} />
            </li>
          ))}
          {rest.slice(0, extra).map((e) => (
            <li key={e.id}>
              <EventRow e={e} current={e.id === selectedId.value} />
            </li>
          ))}
          {rest.length > extra && (
            <li>
              <button type="button" class="m-btn m-btn--wide" onClick={() => (more.value = { q: q.text, n: extra + 40 })}>
                {num(rest.length - extra)} more
              </button>
            </li>
          )}
        </ol>
      ) : (
        !busy &&
        !failed && (
          <div class="m-empty">
            <p>No events match.</p>
            {(q.hours ?? 24) < 168 && (
              <button type="button" class="m-btn" onClick={() => ask(`${q.parts.reduce((t, p) => (p.kind === 'time' ? without({ ...q, text: t }, p) : t), q.text)} last 7 days`)}>
                Last 7 days
              </button>
            )}
            {filtered.value && (
              <button type="button" class="m-btn" onClick={clearFilters}>
                Clear filters
              </button>
            )}
          </div>
        )
      )}
    </section>
  );
}

function Written({ q, nums }: { q: Query; nums: Map<number, number> }) {
  const a = answer.value;
  if (!a)
    return shown.value.length ? (
      <button type="button" class="m-btn m-btn--wide" onClick={() => void writeAnswer(q)}>
        Write an answer
      </button>
    ) : null;
  if (a.state === 'failed')
    return (
      <div class="m-empty">
        <p>{a.error}</p>
        {a.code !== 'quota' && a.code !== 'signed_out' && (
          <button type="button" class="m-btn" onClick={() => void writeAnswer(q)}>
            Try again
          </button>
        )}
      </div>
    );
  return (
    <div class={`m-prose is-${a.state}`} aria-live="polite" aria-busy={a.state !== 'done'}>
      {a.state === 'waiting' ? (
        <div class="m-ghost is-text" role="status" aria-label="Writing">
          <i />
          <i />
          <i />
        </div>
      ) : (
        <CitedText text={a.text} number={(id) => nums.get(id)} />
      )}
      {a.state !== 'done' && (
        <button type="button" class="m-link" onClick={cancelAnswer}>
          Stop
        </button>
      )}
    </div>
  );
}
