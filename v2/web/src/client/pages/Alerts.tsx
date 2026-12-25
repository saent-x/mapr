import type { Alert } from '../../types';
import { alerts, markRead, unread, watches } from '../account';
import { fullDate, isoDay, ms, num, when } from '../format';
import { canNotify, notifying, setNotifying } from '../notify';
import { now } from '../state';
import { EventRow } from '../ui/bits';
import { Page } from './Page';

export default function Alerts() {
  const days = new Map<string, Alert[]>();
  for (const a of alerts.value) {
    const d = isoDay(ms(a.created_at));
    days.set(d, [...(days.get(d) ?? []), a]);
  }
  return (
    <Page
      title="Alerts"
      actions={
        <>
          {unread.value > 0 && (
            <button type="button" class="m-btn" onClick={() => void markRead('all')}>
              Mark {num(unread.value)} read
            </button>
          )}
          {canNotify && (
            <button type="button" role="switch" class="m-switch" aria-checked={notifying.value} onClick={() => void setNotifying(!notifying.value)}>
              Notifications
            </button>
          )}
        </>
      }
    >
      {!alerts.value.length && (
        <div class="m-empty">
          <p>No alerts.</p>
          {!watches.value.length && (
            <a class="m-btn" href="/watchlists">
              Add a watch
            </a>
          )}
        </div>
      )}
      {[...days].map(([d, list]) => (
        <section key={d} class="m-block">
          <h2 class="m-day">{fullDate(ms(`${d}T00:00:00Z`))}</h2>
          <ul class="m-list">
            {list.map((a) => (
              <li key={a.id} class={a.read_at ? '' : 'is-unread'} onClick={() => !a.read_at && void markRead([a.id])}>
                <span class="m-list__from">
                  {a.watch_name}
                  <time dateTime={a.created_at}>{when(a.created_at, now.value)}</time>
                </span>
                <EventRow e={a.event} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Page>
  );
}
