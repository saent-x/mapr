import { signal } from '@preact/signals';
import { useState } from 'preact/hooks';
import type { Watch } from '../../types';
import { addWatch, allowNotifications, editWatch, isSaved, removeWatch, saved, toggleSaved, watches, watchFor, watchMatches } from '../account';
import { ago, buckets, DAY, HOUR, ms, num } from '../format';
import { parseQuery } from '../query';
import { mapPath } from '../router';
import { forSevs, loaded, now, toast } from '../state';
import { Bars, EventRow } from '../ui/bits';
import { IconButton } from '../ui/icons';
import { MiniMap } from '../ui/MiniMap';
import { Page } from './Page';

const tab = signal<'watches' | 'saved'>('watches');

export default function Watchlists() {
  return (
    <Page
      title="Watchlists"
      actions={
        <span class="m-views" role="group" aria-label="Show">
          <button type="button" class="m-link" aria-pressed={tab.value === 'watches'} onClick={() => (tab.value = 'watches')}>
            Watches {num(watches.value.length)}
          </button>
          <button type="button" class="m-link" aria-pressed={tab.value === 'saved'} onClick={() => (tab.value = 'saved')}>
            Saved {num(saved.value.length)}
          </button>
        </span>
      }
    >
      {tab.value === 'watches' ? <Watches /> : <Saved />}
    </Page>
  );
}

function Watches() {
  const [text, setText] = useState('');
  const q = parseQuery(text);
  const known = !!watchFor(text);
  return (
    <>
      <form
        class="m-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!q.text || known) return;
          void addWatch(q.text).then(() => setText(''));
        }}
      >
        <input class="m-input" type="text" aria-label="New watch" placeholder="Attacks in the Sahel" value={text} maxLength={200} onInput={(e) => setText(e.currentTarget.value)} />
        <button type="submit" class="m-btn m-btn--solid" disabled={!q.text || known}>
          Watch
        </button>
      </form>
      {watches.value.length > 0 && (
        <ul class="m-cards">
          {watches.value.map((w) => (
            <WatchCard key={w.id} w={w} />
          ))}
        </ul>
      )}
    </>
  );
}

function WatchCard({ w }: { w: Watch }) {
  const events = watchMatches(w, forSevs.value, now.value);
  const day = events.filter((e) => ms(e.first_seen) >= now.value - DAY);
  const high = events.filter((e) => (e.severity ?? 0) >= 3).length;
  const [name, setName] = useState(w.name);
  const notify = async () => {
    if (!w.notify && !(await allowNotifications())) toast('Notifications are off in this browser. Alerts still show on the Alerts page.');
    await editWatch(w.id, { notify: !w.notify });
  };
  return (
    <li class="m-watch">
      <div class="m-panel__head">
        <input
          class="m-input is-title"
          aria-label="Name"
          value={name}
          maxLength={80}
          onInput={(e) => setName(e.currentTarget.value)}
          onBlur={() => (name.trim() && name.trim() !== w.name ? void editWatch(w.id, { name: name.trim() }) : setName(w.name))}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
        <span class="m-actions">
          <IconButton quiet icon="watch" label={w.notify ? 'Alerts on' : 'Alerts off'} pressed={w.notify} onClick={() => void notify()} />
          <IconButton quiet icon="trash" label="Remove" onClick={() => void removeWatch(w.id)} />
        </span>
      </div>
      <a class="m-watch__map" href={mapPath(null, w.query)} aria-label={`${w.name} on the map`}>
        <MiniMap events={events} label={`${events.length} events`} />
      </a>
      <p class="m-tally">
        <span>
          <b>{loaded.value === 'loading' ? '–' : num(events.length)}</b> events
        </span>
        <span class={high ? 'is-high' : ''}>
          <b>{num(high)}</b> high
        </span>
        {w.last_match_at && <span>{ago(w.last_match_at, now.value)}</span>}
      </p>
      <Bars values={buckets(day.map((e) => ms(e.first_seen)), 24, HOUR, now.value)} live height={28} label="New events per hour" />
    </li>
  );
}

function Saved() {
  if (!saved.value.length) return <p class="m-empty">No saved events.</p>;
  return (
    <ul class="m-list">
      {saved.value.map((s) => (
        <li key={s.event.id}>
          <EventRow e={s.event} />
          <IconButton quiet icon="save" label="Remove from saved" pressed={isSaved(s.event.id)} onClick={() => void toggleSaved(s.event)} />
        </li>
      ))}
    </ul>
  );
}
