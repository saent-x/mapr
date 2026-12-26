import { useEffect, useMemo, useState } from 'preact/hooks';
import type { SourceInfo } from '../../types';
import { get } from '../api';
import { ago, ms, num, safeUrl } from '../format';
import { countryName, fold } from '../geo';
import { now } from '../state';
import { Page } from './Page';

type Key = 'name' | 'region' | 'articles_24h' | 'events_24h' | 'last_ok_at';
const STATUS = { ok: 'Working', slow: 'Slow', down: 'Down', off: 'Off' } as const;
type Status = keyof typeof STATUS;

export default function Sources() {
  const [all, setAll] = useState<SourceInfo[] | null | 'failed'>(null);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [sort, setSort] = useState<[Key, 1 | -1]>(['articles_24h', -1]);
  const load = () => {
    setAll(null);
    get<{ sources: SourceInfo[] }>('/api/sources')
      .then((r) => setAll(r.sources))
      .catch(() => setAll('failed'));
  };
  useEffect(load, []);

  const rows = useMemo(() => {
    if (!Array.isArray(all)) return [];
    const f = fold(text.trim());
    const [k, d] = sort;
    const v = (s: SourceInfo) => (k === 'last_ok_at' ? ms(s.last_ok_at) : k === 'region' ? countryName(s.region) : s[k]);
    return all
      .filter((s) => (!status || s.status === status) && (!f || fold(`${s.name} ${countryName(s.region)} ${s.category ?? ''}`).includes(f)))
      .sort((a, b) => {
        const [x, y] = [v(a), v(b)];
        return (typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y)) * d || a.name.localeCompare(b.name);
      });
  }, [all, text, status, sort]);
  const count = (s: Status) => (Array.isArray(all) ? all.filter((x) => x.status === s).length : 0);
  const top = Math.max(1, ...rows.map((r) => r.articles_24h));

  const Head = ({ k, children, end }: { k: Key; children: string; end?: boolean }) => (
    <th scope="col" class={end ? 'is-num' : ''} aria-sort={sort[0] === k ? (sort[1] === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={() => setSort([k, sort[0] === k ? (-sort[1] as 1 | -1) : k === 'name' || k === 'region' ? 1 : -1])}>
        {children}
      </button>
    </th>
  );
  return (
    <Page title="Sources" actions={Array.isArray(all) && <span class="m-readout">{num(rows.length)}</span>}>
      <div class="m-form">
        <input class="m-input" type="search" aria-label="Find a source" placeholder="Find a source" value={text} onInput={(e) => setText(e.currentTarget.value)} />
        <div class="m-seg" role="group" aria-label="Status">
          {(Object.keys(STATUS) as Status[]).filter((s) => count(s) > 0).map((s) => (
            <button key={s} type="button" class={`m-chip is-status is-${s}`} aria-pressed={status === s} onClick={() => setStatus(status === s ? null : s)}>
              {STATUS[s]} {num(count(s))}
            </button>
          ))}
        </div>
      </div>
      {all === 'failed' ? (
        <div class="m-empty">
          <p>Sources did not load.</p>
          <button type="button" class="m-btn" onClick={load}>
            Try again
          </button>
        </div>
      ) : all === null ? (
        <div class="m-ghost" role="status" aria-label="Loading">
          {Array.from({ length: 10 }, (_, i) => (
            <i key={i} />
          ))}
        </div>
      ) : (
        <table class="m-table">
          <thead>
            <tr>
              <Head k="name">Source</Head>
              <Head k="region">Country</Head>
              <Head k="articles_24h" end>
                Reports 24h
              </Head>
              <Head k="events_24h" end>
                Events 24h
              </Head>
              <Head k="last_ok_at" end>
                Last read
              </Head>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id}>
                <th scope="row">
                  <i class={`m-dot is-${s.status}`} role="img" aria-label={STATUS[s.status]} />
                  <a href={safeUrl(s.url)} target="_blank" rel="noopener noreferrer">
                    {s.name}
                  </a>
                </th>
                <td>{countryName(s.region) || 'International'}</td>
                <td class="is-num">
                  <i class="m-inbar" style={{ width: `${(s.articles_24h / top) * 64}px` }} />
                  {num(s.articles_24h)}
                </td>
                <td class="is-num">{num(s.events_24h)}</td>
                <td class="is-num">{s.last_ok_at ? ago(s.last_ok_at, now.value) : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}
