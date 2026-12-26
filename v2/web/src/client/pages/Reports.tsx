import { useEffect, useState } from 'preact/hooks';
import { reportMarkdown } from '../../markdown';
import type { Report } from '../../types';
import { loadReport, removeReport, reports } from '../account';
import { ApiFailure } from '../api';
import { download, fileName } from '../export';
import { fullDate, ms, plural, safeUrl, when } from '../format';
import { go, mapPath, route } from '../router';
import { CitedText, copy, Severity, whereIs } from '../ui/bits';
import { IconButton } from '../ui/icons';
import { toast } from '../state';
import { Page } from './Page';

export default function Reports() {
  const id = route.value.id;
  return id ? <ReportView key={id} id={id} /> : <ReportList />;
}

function ReportList() {
  const all = reports.value;
  return (
    <Page title="Reports">
      {all.length ? (
        <ul class="m-list">
          {all.map((r) => (
            <li key={r.id}>
              <a class="m-listlink" href={`/reports/${r.id}`}>
                <strong dir="auto">{r.title}</strong>
                <time dateTime={r.created_at}>{fullDate(ms(r.created_at))}</time>
              </a>
              <IconButton quiet icon="trash" label="Delete" onClick={() => void removeReport(r.id)} />
            </li>
          ))}
        </ul>
      ) : (
        <div class="m-empty">
          <p>No reports.</p>
          <a class="m-btn" href="/">
            Ask the map
          </a>
        </div>
      )}
    </Page>
  );
}

function ReportView({ id }: { id: string }) {
  const [r, setR] = useState<Report | 'loading' | 'gone' | 'failed'>('loading');
  useEffect(() => {
    let off = false;
    loadReport(id)
      .then((x) => !off && setR(x ?? 'gone'))
      .catch((e: unknown) => !off && setR(e instanceof ApiFailure && e.status === 404 ? 'gone' : 'failed'));
    return () => {
      off = true;
    };
  }, [id]);
  if (typeof r === 'string')
    return (
      <Page title="Report" narrow>
        {r === 'loading' ? (
          <div class="m-ghost is-text" role="status" aria-label="Loading">
            <i />
            <i />
            <i />
          </div>
        ) : (
          <div class="m-empty">
            <p>{r === 'gone' ? 'This report does not exist.' : 'The report did not load.'}</p>
            <a class="m-btn" href="/reports">
              All reports
            </a>
          </div>
        )}
      </Page>
    );
  const cited = [...new Set([...r.text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
  const events = [...r.events].sort((a, b) => {
    const [i, j] = [cited.indexOf(a.id), cited.indexOf(b.id)];
    return (i < 0 ? 1e6 : i) - (j < 0 ? 1e6 : j);
  });
  const n = new Map(events.map((e, i) => [e.id, i + 1]));
  const doc = () => reportMarkdown({ ...r, events });
  return (
    <Page
      title={r.title}
      narrow
      actions={
        <>
          <button type="button" class="m-btn" onClick={() => download(fileName(r.title, 'md'), 'text/markdown', doc())}>
            Markdown
          </button>
          <button type="button" class="m-btn" onClick={() => void copy(doc()).then((ok) => toast(ok ? 'Report copied' : 'Copying is blocked in this browser'))}>
            Copy
          </button>
          <button type="button" class="m-btn" onClick={() => print()}>
            Print
          </button>
          <IconButton quiet icon="trash" label="Delete" onClick={() => void removeReport(r.id).then(() => go('/reports'))} />
        </>
      }
    >
      <p class="m-meta">
        {fullDate(ms(r.created_at))} · <a href={mapPath(null, r.question)}>{r.question}</a>
      </p>
      <article class="m-prose">
        <CitedText text={r.text} number={(x) => n.get(x)} />
      </article>
      <ol class="m-evidence">
        {events.map((e, i) => (
          <li key={e.id} id={`e${e.id}`}>
            <b>{i + 1}</b>
            <div>
              <a href={`/e/${e.id}`}>
                <strong dir="auto">{e.title}</strong>
              </a>
              <span class="m-meta">
                <Severity level={e.severity} />
                <span>{[whereIs(e), plural(e.source_count, 'source'), when(e.last_seen, 0)].filter(Boolean).join(' · ')}</span>
              </span>
              {e.sources.map((s) => (
                <a key={s.url} class="m-cite" href={safeUrl(s.url)} target="_blank" rel="noopener noreferrer">
                  {s.source}
                </a>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </Page>
  );
}
