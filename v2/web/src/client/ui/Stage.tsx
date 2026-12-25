// The map and what floats on it.
import { effect, signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { buckets, HOUR, ms, num, plural, when } from '../format';
import { countries, countryName, loadPlaces, place } from '../geo';
import type { Pads } from '../map/labels';
import { MapView } from '../map/view';
import { countryBox, joinBoxes, loadWorld, type Box } from '../map/world';
import { targets } from '../query';
import { route } from '../router';
import * as s from '../state';
import { AnswerPanel, narrowTo } from './Answer';
import { Ask } from './Ask';
import { Bars, Severity } from './bits';
import { Detail, SpotPanel } from './Detail';
import { Feed } from './Feed';
import { IconButton } from './icons';
import { LayersPanel } from './LayersPanel';
import { Sheet, sheetPad } from './Sheet';
import { Timeline } from './Timeline';

interface Hover {
  mark: string | null;
  country: string | null;
  x: number;
  y: number;
}
const hover = signal<Hover | null>(null);
export const view = signal<MapView | null>(null);
const unsupported = signal(false);
/** The whole map is in view. */
const whole = signal(true);

function pads(): Pads {
  if (s.phone.value) return { l: 12, r: 12, t: 12, b: sheetPad.value };
  const left = s.query.value ? 380 : 292;
  const right = s.selected.value || s.selectedId.value !== null || s.spot.value ? 400 : s.layersOpen.value ? 268 : 72;
  return { l: left, r: right, t: 16, b: 92 };
}

function pick(key: string) {
  const at = s.spots.value.all.get(key);
  if (!at) return;
  hover.value = null;
  const q = s.query.value;
  const ids = new Set(s.shown.value.map((e) => e.id));
  const mine = q ? at.events.filter((e) => ids.has(e.id)) : at.events;
  const list = mine.length ? mine : at.events;
  if (list.length === 1) {
    s.spot.value = null;
    s.select(list[0]!.id);
  } else {
    if (s.selectedId.value !== null) s.select(null);
    s.spot.value = key;
  }
}

async function boxOf(): Promise<Box | null> {
  const q = s.query.value;
  if (!q) return null;
  if (q.place) {
    const [x, y] = q.place.at;
    return [x - 2.2, y - 1.6, x + 2.2, y + 1.6];
  }
  const a2s = targets(q);
  const w = await loadWorld(110).catch(() => null);
  if (a2s.length && w) {
    const boxes = a2s.map((a) => countryBox(w, a)).filter((b): b is Box => !!b);
    // small countries are missing from the coarse map
    for (const a of a2s) {
      const c = countryBox(w, a) ? null : countries.get(a)?.at;
      if (c && a2s.length < 4) boxes.push([c[0] - 1.5, c[1] - 1.2, c[0] + 1.5, c[1] + 1.2]);
    }
    return joinBoxes(boxes);
  }
  const pts = s.ranked.value.slice(0, 40).map((e) => s.spots.value.all.get(s.spotOf(e.id) ?? '')?.at).filter((p): p is [number, number] => !!p);
  if (!pts.length) return null;
  const b = joinBoxes(pts.map(([x, y]): Box => [x - 3, y - 3, x + 3, y + 3]))!;
  return b[2] - b[0] > 200 ? null : b;
}

export function Stage() {
  const host = useRef<HTMLDivElement>(null);
  const covered = route.value.page !== 'map';

  useLayoutEffect(() => {
    const el = host.current!;
    let map: MapView;
    try {
      map = new MapView(
        el,
        {
          onMark: pick,
          onCountry: (a2) => {
            const q = s.query.value;
            s.ask(q && !(q.countries.size === 1 && !q.categories.size && !q.words.length) ? narrowTo(q, countryName(a2)) : countryName(a2));
          },
          onSea: () => {
            if (s.selectedId.value !== null) s.select(null);
            else if (s.spot.value) s.spot.value = null;
          },
          onHover: (h) => (hover.value = h),
          onMove: () => (hover.value = null),
          onWhole: (w) => (whole.value = w),
        },
        { ...s.layers.value },
        s.mode.value,
        () => s.phone.value,
      );
    } catch {
      unsupported.value = true;
      return;
    }
    view.value = map;
    map.setPads(pads(), true);
    map.resize();
    const stops = [
      effect(() => map.setScene(s.scene.value)),
      effect(() => map.setMode(s.mode.value)),
      effect(() => map.point(s.pointed.value === null ? null : s.spotOf(s.pointed.value) ?? null)),
      effect(() => map.setPads(pads())),
      effect(() => {
        const on = s.layers.value;
        for (const k of Object.keys(on) as Array<keyof typeof on>) if (map.layers[k] !== on[k]) map.setLayer(k, on[k]);
      }),
      effect(() => {
        s.theme.value;
        requestAnimationFrame(() => map.retheme());
      }),
    ];
    const dark = matchMedia('(prefers-color-scheme: dark)');
    const retheme = () => map.retheme();
    dark.addEventListener('change', retheme);
    void document.fonts.ready.then(retheme);
    const ro = new ResizeObserver(() => map.resize());
    ro.observe(el);
    const idle = 'requestIdleCallback' in window ? requestIdleCallback : (f: () => void) => setTimeout(f, 800);
    idle(() => {
      void loadPlaces()
        .then((p) => {
          map.setPlaces(p);
          s.placesReady.value++;
        })
        .catch(() => {});
    });

    // the camera follows the question and the chosen event
    let first = true;
    let asked = '';
    let chosen: string | null = null;
    stops.push(
      effect(() => {
        const text = s.query.value?.text ?? '';
        const ready = s.loaded.value !== 'loading';
        s.placesReady.value;
        const key = `${text}|${s.query.value?.place?.name ?? ''}`;
        if (!ready || key === asked) return;
        asked = key;
        const had = !first;
        first = false;
        if (!text) {
          if (had && s.selectedId.peek() === null) map.home();
          return;
        }
        if (s.selectedId.peek() !== null) return;
        void boxOf().then((b) => (b ? map.flyBox(b) : map.home()));
      }),
      effect(() => {
        const e = s.selected.value;
        const key = e ? s.spotOf(e.id) ?? null : s.spot.value;
        if (key === chosen) return;
        const before = chosen;
        chosen = key;
        const at = key ? s.spots.peek().all.get(key)?.at : undefined;
        if (at) map.flyTo(at);
        else if (before && s.query.peek()) void boxOf().then((b) => b && map.flyBox(b));
      }),
      effect(() => {
        const id = s.freshId.value;
        if (!s.follow.value || id === null || s.query.peek() || s.selectedId.peek() !== null || s.replay.peek()) return;
        const key = s.spots.peek().of.get(id);
        const at = key ? s.spots.peek().all.get(key)?.at : undefined;
        if (at && s.arrived.peek().has(id)) map.flyTo(at);
      }),
    );
    return () => {
      dark.removeEventListener('change', retheme);
      ro.disconnect();
      for (const f of stops) f();
      map.destroy();
      view.value = null;
    };
  }, []);

  useEffect(() => view.value?.sleep(covered), [covered]);

  const picked = s.selectedId.value !== null;
  const right = picked ? <Detail /> : s.spot.value ? <SpotPanel /> : null;
  return (
    <main class="d-stage" hidden={covered}>
      <div class="d-map" ref={host} />
      {unsupported.value && <p class="d-nomap">This browser cannot draw the map.</p>}
      {s.phone.value ? (
        <>
          {!whole.value && (
            <div class="d-zoom">
              <IconButton icon="home" label="Whole map" onClick={() => view.value?.home()} />
            </div>
          )}
          <Sheet />
        </>
      ) : (
        <>
          <div class="d-left">
            {s.query.value ? <AnswerPanel /> : <Feed />}
            <Timeline />
          </div>
          <div class="d-right">{right ?? <LayersPanel />}</div>
          <div class="d-ask">
            <Ask />
          </div>
          {!right && (
            <div class="d-zoom">
              <IconButton icon="plus" label="Zoom in" onClick={() => view.value?.zoomBy(1.7)} />
              <IconButton icon="minus" label="Zoom out" onClick={() => view.value?.zoomBy(1 / 1.7)} />
              <IconButton icon="home" label="Whole map" onClick={() => view.value?.home()} />
            </div>
          )}
          <HoverCard />
        </>
      )}
    </main>
  );
}

/** What the pointer rests on: a mark's events, or a country's last day. */
function HoverCard() {
  const h = hover.value;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !h) return;
    const host = el.parentElement!;
    const [w, t] = [el.offsetWidth, el.offsetHeight];
    const x = h.x + 18 + w > host.clientWidth - 12 ? h.x - w - 18 : h.x + 18;
    const y = Math.min(h.y + 18, host.clientHeight - t - 12);
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(Math.max(8, y))}px)`;
  });
  if (!h) return null;
  const mark = h.mark ? s.spots.value.all.get(h.mark) : undefined;
  if (mark) {
    const top = [...mark.events].sort((a, b) => b.source_count - a.source_count);
    const country = countryName(mark.country);
    return (
      <div class="m-pop" ref={ref}>
        <div class="m-panel__head">
          <h3>{[mark.name, country !== mark.name && country].filter(Boolean).join(', ')}</h3>
          <Severity level={mark.sev} />
        </div>
        {top.slice(0, 3).map((e) => (
          <p key={e.id} dir="auto">
            {e.title}
          </p>
        ))}
        <span class="m-meta">
          {plural(mark.events.length, 'event')} · {plural(mark.weight, 'source')} · {when(Math.max(...mark.events.map((e) => ms(e.last_seen))), s.now.value)}
        </span>
      </div>
    );
  }
  if (!h.country) return null;
  const here = s.shown.value.filter((e) => place(e).country === h.country);
  const high = here.filter((e) => (e.severity ?? 0) >= 3).length;
  const span = s.windowHours.value * HOUR;
  const top = [...here].sort((a, b) => (b.severity ?? 0) * 40 + b.source_count - (a.severity ?? 0) * 40 - a.source_count);
  return (
    <div class="m-pop" ref={ref}>
      <div class="m-panel__head">
        <h3>{countryName(h.country)}</h3>
        <span class="m-readout">{num(here.length)}</span>
      </div>
      {here.length > 0 && (
        <>
          <Bars values={buckets(here.map((e) => ms(e.first_seen)), 24, span / 24, s.now.value)} live height={32} label="New events" />
          {top.slice(0, 2).map((e) => (
            <p key={e.id} dir="auto">
              {e.title}
            </p>
          ))}
          <span class="m-meta">
            {high ? `${num(high)} high · ` : ''}
            {plural(here.reduce((n, e) => n + e.source_count, 0), 'source')}
          </span>
        </>
      )}
    </div>
  );
}
