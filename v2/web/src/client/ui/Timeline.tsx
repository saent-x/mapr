// New events over the window, and the handle that replays them on the map.
import { computed } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { buckets, day, HOUR, ms } from '../format';
import { count, now, play, replay, shown, windowHours } from '../state';
import { IconButton } from './icons';

const STEPS: Record<number, [n: number, name: string]> = { 1: [12, '5 minutes'], 6: [24, '15 minutes'], 24: [24, 'hour'], 168: [28, '6 hours'], 720: [30, 'day'] };
const plan = computed(() => {
  const h = windowHours.value;
  const [n, name] = STEPS[h] ?? (h <= 24 ? [h, 'hour'] : [Math.min(30, Math.ceil(h / 24)), 'day']);
  return { n, name, step: (h * HOUR) / n };
});

const W = 288;
const H = 96;
const L = 24;
const T = 6;
const B = 18;
const nice = (v: number) => [4, 6, 10, 20, 40, 60, 100, 200, 400, 600, 1000].find((x) => x >= v) ?? Math.ceil(v / 1000) * 1000;

export function Timeline() {
  const svg = useRef<SVGSVGElement>(null);
  const { n, name, step } = plan.value;
  // bars start on whole steps of the clock, so the last one is still filling
  const end = Math.ceil(now.value / step) * step;
  const start = end - n * step;
  const counts = buckets(shown.value.map((e) => ms(e.first_seen)), n, step, end);
  const total = counts.reduce((a, b) => a + b, 0);
  const max = nice(Math.max(1, ...counts));
  const bw = (W - L) / n;
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const r = replay.value;
  const at = r ? L + ((r.t - start) / (end - start)) * (W - L) : W;
  const label = (t: number) => (windowHours.value > 48 ? day(t) : new Date(t).toISOString().slice(11, 16));

  const seek = (e: PointerEvent) => {
    const b = svg.current!.getBoundingClientRect();
    const u = Math.max(0, Math.min(1, (((e.clientX - b.left) / b.width) * W - L) / (W - L)));
    const t = start + u * (end - start);
    replay.value = t > now.value - step / 8 ? null : { t, playing: false };
  };
  const nudge = (e: KeyboardEvent) => {
    const d = { ArrowLeft: -1, ArrowRight: 1, PageDown: -4, PageUp: 4 }[e.key];
    if (e.key === ' ' || e.key === 'Enter') play();
    else if (e.key === 'Home') replay.value = { t: start, playing: false };
    else if (e.key === 'End') replay.value = null;
    else if (d) {
      const t = (r?.t ?? now.value) + d * step;
      replay.value = t >= now.value ? null : { t: Math.max(start, t), playing: false };
    } else return;
    e.preventDefault();
  };
  return (
    <section class="m-timeline" aria-label={`New events per ${name}`}>
      <div class="m-panel__head">
        <h2>{r ? <time>{`${day(r.t)} ${new Date(r.t).toISOString().slice(11, 16)}`}</time> : `New events per ${name}`}</h2>
        <span class="m-actions">
          {r ? (
            <button type="button" class="m-link" onClick={() => (replay.value = null)}>
              Live
            </button>
          ) : (
            <span class="m-readout">{count(total)}</span>
          )}
          <IconButton quiet icon={r?.playing ? 'pause' : 'play'} label={r?.playing ? 'Pause' : 'Replay'} onClick={play} />
        </span>
      </div>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        class="m-chart"
        role="slider"
        tabindex={0}
        aria-label="Moment shown"
        aria-valuemin={start}
        aria-valuemax={now.value}
        aria-valuenow={Math.round(r?.t ?? now.value)}
        aria-valuetext={r ? `${day(r.t)} ${new Date(r.t).toISOString().slice(11, 16)} UTC` : 'Live'}
        onKeyDown={nudge}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          seek(e);
        }}
        onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && seek(e)}
      >
        {[max / 2, max].map((v) => (
          <g key={v}>
            <line class="grid" x1={L} x2={W} y1={y(v)} y2={y(v)} />
            <text x="0" y={y(v) + 3.5}>{v}</text>
          </g>
        ))}
        {counts.map((v, i) => {
          const t = start + (i + 0.5) * step;
          return v ? <rect key={i} class={`bar${!r && i === n - 1 ? ' is-now' : ''}${r && t > r.t ? ' is-ahead' : ''}`} x={L + i * bw + bw * 0.08} width={bw * 0.84} y={Math.min(y(v), H - B - 1.5)} height={Math.max(1.5, H - B - y(v))} /> : null;
        })}
        <line class="base" x1={L} x2={W} y1={H - B + 0.5} y2={H - B + 0.5} />
        {[0, 1, 2, 3].map((i) => (
          <text key={i} x={L + (i * (W - L)) / 4} y={H - 4}>
            {label(start + (i * (end - start)) / 4)}
          </text>
        ))}
        <text class="now" x={W} y={H - 4} text-anchor="end">
          now
        </text>
        {r && (
          <g class="head">
            <line x1={at} x2={at} y1="0" y2={H - B} />
            <circle cx={at} cy={H - B} r="4.5" />
          </g>
        )}
      </svg>
    </section>
  );
}
