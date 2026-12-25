// Phone: one sheet over the map, dragged between a strip, half and full, with the input docked under it.
import { computed, signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { query, selectedId, spot } from '../state';
import { AnswerPanel } from './Answer';
import { Ask } from './Ask';
import { Detail, SpotPanel } from './Detail';
import { Feed } from './Feed';
import { LayersPanel } from './LayersPanel';
import { Timeline } from './Timeline';

type Stop = 'strip' | 'half' | 'full';
type Tab = 'feed' | 'time' | 'layers';
const stop = signal<Stop>('strip');
const tab = signal<Tab>('feed');
const DOCK = 72;
const STRIP = 52;
const room = signal(600);

const kind = computed(() => (selectedId.value !== null ? 'event' : spot.value ? 'spot' : query.value ? 'answer' : 'tabs'));
/** The time chart is short: it leaves the map the room to replay in. */
const half = computed(() => (kind.value === 'tabs' && tab.value === 'time' ? 224 : Math.round(room.value * 0.46)));
const height = computed(() => (stop.value === 'strip' ? STRIP : stop.value === 'half' ? half.value : room.value - DOCK - 8));
/** How much of the map's foot the sheet and the input cover. A full sheet hides the map, so it counts as half. */
export const sheetPad = computed(() => DOCK + 12 + Math.min(height.value, half.value));

export function Sheet() {
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; h: number; t: number; moved: number } | null>(null);
  const k = kind.value;
  const key = k === 'event' ? `e${selectedId.value}` : k === 'answer' ? `q${query.value!.text}` : k === 'spot' ? spot.value : 'tabs';

  useEffect(() => {
    const host = box.current!.parentElement!;
    const ro = new ResizeObserver(() => host.clientHeight && (room.value = host.clientHeight));
    ro.observe(host);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    body.current?.scrollTo(0, 0);
    if (k !== 'tabs' && stop.value === 'strip') stop.value = 'half';
    else if (k === 'tabs') stop.value = 'strip';
  }, [key]);

  const order: Stop[] = ['strip', 'half', 'full'];
  const settle = (h: number, v: number) => {
    // a flick goes one stop on; otherwise the nearest one
    const i = order.indexOf(stop.value);
    if (Math.abs(v) > 0.5) return order[Math.max(0, Math.min(2, i + (v > 0 ? 1 : -1)))]!;
    const at: Record<Stop, number> = { strip: STRIP, half: half.value, full: room.value - DOCK - 8 };
    return order.reduce((a, b) => (Math.abs(at[b] - h) < Math.abs(at[a] - h) ? b : a));
  };
  return (
    <>
      <div class={`d-sheet is-${stop.value}`} ref={box} style={{ height: `${height.value}px`, bottom: `${DOCK}px` }}>
        <div
          class="d-sheet__grip"
          onPointerDown={(e) => {
            if ((e.target as Element).closest('button')) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { y: e.clientY, h: box.current!.offsetHeight, t: e.timeStamp, moved: 0 };
            box.current!.classList.add('is-held');
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            d.moved = d.y - e.clientY;
            box.current!.style.height = `${Math.max(STRIP, Math.min(room.value - DOCK - 8, d.h + d.moved))}px`;
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            box.current!.classList.remove('is-held');
            if (!d) return;
            if (Math.abs(d.moved) < 5) stop.value = stop.value === 'strip' ? 'half' : 'strip';
            else stop.value = settle(d.h + d.moved, d.moved / Math.max(1, e.timeStamp - d.t));
            box.current!.style.height = `${height.value}px`;
          }}
        >
          <button type="button" class="d-sheet__bar" aria-label={stop.value === 'strip' ? 'Open' : 'Close'} aria-expanded={stop.value !== 'strip'} onClick={() => (stop.value = stop.value === 'strip' ? 'half' : 'strip')} />
          {k === 'tabs' && (
            <div class="d-tabs" role="tablist">
              {(['feed', 'time', 'layers'] as Tab[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={tab.value === t && stop.value !== 'strip'}
                  onClick={() => {
                    if (stop.value === 'strip') stop.value = 'half';
                    else if (tab.value === t) stop.value = 'strip';
                    tab.value = t;
                  }}
                >
                  {t === 'feed' ? 'Events' : t === 'time' ? 'Time' : 'Layers'}
                </button>
              ))}
            </div>
          )}
        </div>
        <div class="d-sheet__body" ref={body} inert={stop.value === 'strip'}>
          {k === 'event' ? <Detail /> : k === 'spot' ? <SpotPanel /> : k === 'answer' ? <AnswerPanel /> : tab.value === 'feed' ? <Feed /> : tab.value === 'time' ? <Timeline /> : <LayersPanel />}
        </div>
      </div>
      <div class="d-dock">
        <Ask />
      </div>
    </>
  );
}
