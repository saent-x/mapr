import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import type { Cited, DeskEvent } from '../../types';
import { num, plural, when } from '../format';
import { placeName } from '../geo';
import { SEVERITIES } from '../query';
import { mapPath, route } from '../router';
import { arrived, fromCited, now, pointed, toasts } from '../state';

const SEV_CLASS = ['none', 'low', 'elevated', 'high', 'critical'] as const;

export const Severity = ({ level }: { level: number | null }) => <span class={`m-sev is-${SEV_CLASS[level ?? 0]}`}>{SEVERITIES[level ?? 0]}</span>;

export const whereIs = (e: DeskEvent | Cited) => placeName('regions' in e ? e : fromCited(e));

export const eventHref = (id: number) => mapPath(id, route.value.page === 'map' ? route.value.q : '');

/** Facts side by side, kept apart by space rather than separator characters. Empty ones are left out. */
export function Facts({ items, block, class: cls }: { items: ComponentChildren[]; block?: boolean; class?: string }) {
  const Tag = block ? 'div' : 'span';
  return (
    <Tag class={`m-facts${cls ? ` ${cls}` : ''}`}>
      {items.filter((x) => x !== '' && x !== null && x !== undefined && x !== false).map((x, i) => (
        <span key={i}>{x}</span>
      ))}
    </Tag>
  );
}

/** An event as one row: headline, then place, sources and time. */
export function EventRow({ e, n, current, time = 'last' }: { e: DeskEvent | Cited; n?: number; current?: boolean; time?: 'first' | 'last' }) {
  const where = whereIs(e);
  const age = now.value - Date.parse(e.last_seen);
  return (
    <a
      class={`m-event is-${SEV_CLASS[e.severity ?? 0]}${n ? ' is-numbered' : ''}${arrived.value.has(e.id) ? ' is-new' : ''}${age > 6 * 3_600_000 && !n ? ' is-old' : ''}`}
      href={eventHref(e.id)}
      aria-current={current ? 'true' : undefined}
      onPointerEnter={(p) => p.pointerType === 'mouse' && (pointed.value = e.id)}
      onPointerLeave={() => (pointed.value = null)}
    >
      <b class="m-event__mark" aria-hidden={n ? undefined : 'true'}>
        {n ?? ''}
      </b>
      <strong dir="auto">{e.title}</strong>
      <span class="m-event__meta">
        {where && <span>{where}</span>}
        <span title={plural(e.source_count, 'source')}>
          {num(e.source_count)}
          <span class="sr"> {e.source_count === 1 ? 'source' : 'sources'}</span>
        </span>
        <time dateTime={e.last_seen}>{when(time === 'first' && 'first_seen' in e ? e.first_seen : e.last_seen, now.value)}</time>
      </span>
    </a>
  );
}

/** Text whose [id] citations become numbered links. */
export function CitedText({ text, number }: { text: string; number: (id: number) => number | undefined }) {
  return (
    <>
      {text
        .split(/\n{2,}/)
        .filter((p) => p.trim())
        .map((p, i) => (
          <p key={i} dir="auto">
            {p.split(/((?:\s?\[\d+\])+|\*\*[^*]+\*\*)/).map((bit, k) => {
              if (bit.startsWith('**')) return <strong key={k}>{bit.slice(2, -2)}</strong>;
              const ids = /^\s?\[\d+\]/.test(bit) ? [...bit.matchAll(/\d+/g)].map((m) => Number(m[0])) : null;
              if (!ids) return bit.replace(/^#+\s*/gm, '');
              return ids.map((id) => {
                const n = number(id);
                return n ? (
                  <a key={id} class="m-ref" href={eventHref(id)} aria-label={`Source ${n}`}>
                    {n}
                  </a>
                ) : null;
              });
            })}
          </p>
        ))}
    </>
  );
}

export function Bars({ values, live = false, height = 56, label }: { values: number[]; live?: boolean; height?: number; label: string }) {
  const max = Math.max(1, ...values);
  const w = 100 / values.length;
  return (
    <svg class="m-bars" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" style={{ height: `${height}px` }} role="img" aria-label={label}>
      {values.map((v, i) => {
        const h = v ? Math.max(1.5, (v / max) * (height - 1)) : 0;
        return <rect key={i} class={live && i === values.length - 1 ? 'is-now' : ''} x={i * w + w * 0.1} width={w * 0.8} y={height - 1 - h} height={h} />;
      })}
      <line x1="0" x2="100" y1={height - 0.5} y2={height - 0.5} />
    </svg>
  );
}

/** A menu that opens under its button, closes on Escape, a click outside or a choice, and moves with the arrows. */
export function Menu({ id, open, onClose, label, children }: { id: string; open: boolean; onClose: () => void; label: string; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement as HTMLElement | null;
    const items = () => [...ref.current!.querySelectorAll<HTMLElement>('a, button')];
    items()[0]?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        back?.focus();
      }
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const all = items();
      all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
    };
    const out = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!ref.current!.contains(t) && !t.closest(`[aria-controls="${id}"]`)) onClose();
    };
    addEventListener('keydown', key, true);
    addEventListener('pointerdown', out, true);
    return () => {
      removeEventListener('keydown', key, true);
      removeEventListener('pointerdown', out, true);
    };
  }, [open]);
  if (!open) return null;
  return (
    <div class="m-menu" id={id} ref={ref} aria-label={label} role="group" onClick={(e) => (e.target as Element).closest('a, button:not([data-stay])') && onClose()}>
      {children}
    </div>
  );
}

export const Toasts = () => (
  <div class="m-toasts" role="status">
    {toasts.value.map((t) => (
      <div class="m-toast" key={t.id}>
        <span>{t.text}</span>
        {t.action && (
          <button
            type="button"
            class="m-link"
            onClick={() => {
              t.action!.run();
              toasts.value = toasts.value.filter((x) => x.id !== t.id);
            }}
          >
            {t.action.label}
          </button>
        )}
      </div>
    ))}
  </div>
);

export async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
