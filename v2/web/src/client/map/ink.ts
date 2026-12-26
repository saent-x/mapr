// The theme's colours for canvases, resolved by the browser so any CSS colour works.
export type Rgb = [number, number, number];

export function inks<K extends string>(host: Element, names: readonly K[]): Record<K, Rgb> {
  const probe = document.createElement('i');
  probe.style.display = 'none';
  host.append(probe);
  const out = {} as Record<K, Rgb>;
  for (const n of names) {
    probe.style.color = `var(--${n})`;
    const m = getComputedStyle(probe).color.match(/[\d.]+/g)!.map(Number);
    out[n] = [m[0]! / 255, m[1]! / 255, m[2]! / 255];
  }
  probe.remove();
  return out;
}

export const css = ([r, g, b]: Rgb) => `rgb(${r * 255} ${g * 255} ${b * 255})`;
