// A small printed sheet with an answer's events on it.
import { useEffect, useRef } from 'preact/hooks';
import type { DeskEvent } from '../../types';
import { countries, place } from '../geo';
import { css, inks } from '../map/ink';
import { equalEarth, RAD, SHEET, type LonLat } from '../map/proj';
import { countryAt, loadWorld } from '../map/world';
import { theme } from '../state';

const STEP = 3.4;
let dots: Promise<LonLat[]> | null = null;
/** Land as a coarse lattice, worked out once. */
const landDots = () =>
  (dots ??= loadWorld(110).then((w) => {
    const out: LonLat[] = [];
    for (let lat = -56; lat <= 80; lat += STEP) {
      const step = STEP / Math.max(0.2, Math.cos(lat * RAD));
      for (let lon = -180; lon < 180; lon += step) if (countryAt(w, [lon, lat])) out.push([lon, lat]);
    }
    return out;
  }));

export function MiniMap({ events, label }: { events: DeskEvent[]; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const look = theme.value;
  useEffect(() => {
    let gone = false;
    const draw = async () => {
      const land = await landDots().catch(() => []);
      const cv = ref.current;
      if (gone || !cv) return;
      const dpr = Math.min(2, devicePixelRatio || 1);
      const w = cv.clientWidth;
      const h = cv.clientHeight;
      cv.width = w * dpr;
      cv.height = h * dpr;
      const cx = cv.getContext('2d')!;
      cx.scale(dpr, dpr);
      // cut the far south: nothing is reported there
      const k = Math.min(w / (SHEET[0] * 2), h / 2.25);
      const at = ([lon, lat]: LonLat): [number, number] => {
        const [x, y] = equalEarth(lon * RAD, lat * RAD);
        return [w / 2 + x * k, h * 0.555 - y * k];
      };
      const ink = inks(cv.parentElement!, ['land', 'signal', 'high']);
      cx.fillStyle = css(ink.land);
      for (const p of land) {
        const [x, y] = at(p);
        cx.beginPath();
        cx.arc(x, y, 0.8, 0, 7);
        cx.fill();
      }
      for (const e of [...events].sort((a, b) => (a.severity ?? 0) - (b.severity ?? 0))) {
        const p = place(e);
        const ll = p.point ?? (p.country ? countries.get(p.country)?.at : undefined);
        if (!ll) continue;
        const [x, y] = at(ll);
        const high = (e.severity ?? 0) >= 3;
        cx.fillStyle = css(high ? ink.high : ink.signal);
        cx.beginPath();
        cx.arc(x, y, Math.min(5, 1.6 + Math.log2(1 + e.source_count) * 0.5), 0, 7);
        cx.fill();
      }
    };
    void draw();
    const ro = new ResizeObserver(() => void draw());
    if (ref.current) ro.observe(ref.current);
    return () => {
      gone = true;
      ro.disconnect();
    };
  }, [events, look]);
  return <canvas ref={ref} class="m-minimap" role="img" aria-label={label} />;
}
