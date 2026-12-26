// The words on the map: place names, numbered pins and callouts, country and city names. One
// element per thing, moved with a transform, so a click or focus always lands on the same node.
import type { Camera, LonLat } from './proj';

export interface Pads {
  l: number;
  r: number;
  t: number;
  b: number;
}

export interface Callout {
  /** Mark it points at. */
  key: string;
  /** Number(s) shown, as in the answer's list. */
  n: string;
  name: string;
  meta: string[];
  title: string;
  severe: boolean;
  /** Draw the full card where it fits; otherwise only the numbered pin. */
  card: boolean;
}

export interface Candidate {
  key: string;
  at: LonLat;
  /** Height above the ground at the tip, radians. */
  alt: number;
  name: string;
  count: number;
  severe: boolean;
  /** Bigger goes first. */
  rank: number;
  kind: 'focus' | 'fresh' | 'event';
}

export interface Name {
  key: string;
  at: LonLat;
  name: string;
  /** Hidden until the map is this close, pixels per radian. */
  from: number;
  kind: 'country' | 'city';
  rank: number;
}

type Box = [number, number, number, number];
const hits = (b: Box, all: Box[]) => all.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
const CARD_W = 236;

interface Node {
  el: HTMLElement;
  text: string;
  w: number;
  h: number;
  /** Offset from the projected point. */
  dx: number;
  dy: number;
  at: LonLat;
  alt: number;
  seen: number;
}

export class Labels {
  private readonly root = document.createElement('div');
  private readonly wires = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  private readonly nodes = new Map<string, Node>();
  private round = 0;

  constructor(
    host: HTMLElement,
    private readonly phone: () => boolean,
    onPick: (key: string) => void,
  ) {
    this.root.className = 'map-labels';
    this.wires.setAttribute('class', 'map-wires');
    this.wires.setAttribute('aria-hidden', 'true');
    host.append(this.wires, this.root);
    this.root.addEventListener('click', (e) => {
      const key = (e.target as Element).closest<HTMLElement>('[data-key]')?.dataset.key;
      if (key) onPick(key);
    });
  }

  private node(id: string, tag: 'button' | 'span', cls: string, key: string | null, text: string, build: (el: HTMLElement) => void, at: LonLat, alt: number): Node {
    let n = this.nodes.get(id);
    if (!n) {
      const el = document.createElement(tag);
      if (tag === 'button') (el as HTMLButtonElement).type = 'button';
      if (key !== null) el.dataset.key = key;
      this.root.append(el);
      n = { el, text: '', w: 0, h: 0, dx: 0, dy: 0, at, alt, seen: 0 };
      this.nodes.set(id, n);
    }
    const sig = `${cls}|${text}`;
    if (n.text !== sig) {
      n.text = sig;
      n.el.className = cls;
      build(n.el);
      n.el.hidden = false; // a hidden element has no size
      n.w = n.el.offsetWidth;
      n.h = n.el.offsetHeight;
    }
    n.at = at;
    n.alt = alt;
    return n;
  }

  /** Choose what to show and where; `move` then only follows the camera. */
  layout(c: Camera, pads: Pads, marks: Candidate[], names: Name[], calls: Callout[], byKey: Map<string, Candidate>) {
    const round = ++this.round;
    const boxes: Box[] = [];
    const inFrame = (b: Box) => b[0] >= pads.l - 8 && b[2] <= c.w - pads.r + 8 && b[1] >= pads.t - 8 && b[3] <= c.h - pads.b + 8;
    const onPaper = (at: LonLat, alt: number) => {
      const p = c.project(at[0], at[1], alt);
      return p.front && p.vis > 0.02 ? p : null;
    };
    const keep = (n: Node, x: number, y: number, dx: number, dy: number) => {
      n.dx = dx;
      n.dy = dy;
      n.seen = round;
      n.el.style.transform = `translate(${Math.round(x + dx)}px, ${Math.round(y + dy)}px)`;
      n.el.hidden = false;
    };

    // pins first: they mark the answer; then as many cards as fit beside them
    const pinned = new Set<string>();
    const placed: Array<{ call: Callout; x: number; y: number; m: Candidate }> = [];
    for (const call of calls) {
      const m = byKey.get(call.key);
      const p = m && onPaper(m.at, m.alt);
      if (!m || !p) continue;
      pinned.add(m.key);
      const label = `${call.n}. ${call.name}. ${call.title}`;
      const n = this.node(`pin:${m.key}`, 'button', `m-pin${call.severe ? ' is-severe' : ''}`, m.key, call.n, (el) => {
        el.textContent = call.n;
        el.setAttribute('aria-label', label);
      }, m.at, m.alt);
      if (p.x < 0 || p.x > c.w || p.y < 0 || p.y > c.h) continue;
      // two pins at one tip sit side by side or stacked, still touching it
      const at = (dx: number, dy: number): Box => [p.x + dx, p.y + dy, p.x + dx + n.w, p.y + dy + n.h];
      const [mx, my] = [-n.w / 2, -n.h / 2];
      const free = [[mx, my], [2, my], [-n.w - 2, my], [mx, -n.h - 2], [mx, 2], [2, -n.h - 2], [-n.w - 2, -n.h - 2]].find(([dx, dy]) => !hits(at(dx!, dy!), boxes)) ?? [mx, my];
      boxes.push(at(free[0]!, free[1]!));
      keep(n, p.x, p.y, free[0]!, free[1]!);
      placed.push({ call, x: p.x, y: p.y, m });
    }
    const cards: Array<{ n: Node; m: Candidate }> = [];
    if (!this.phone())
      for (const { call, x, y, m } of placed) {
        if (!call.card) continue;
        const n = this.node(`card:${m.key}`, 'button', `m-callout${call.severe ? ' is-severe' : ''}`, m.key, `${call.name}|${call.meta.join('|')}|${call.title}`, (el) => {
          const [strong, span, p] = [document.createElement('strong'), document.createElement('span'), document.createElement('p')];
          strong.textContent = call.name;
          span.className = 'm-facts';
          span.replaceChildren(...call.meta.map((t) => Object.assign(document.createElement('span'), { textContent: t })));
          p.textContent = call.title;
          p.dir = 'auto';
          el.replaceChildren(strong, span, p);
          el.tabIndex = -1; // the pin is the keyboard target
        }, m.at, m.alt);
        const [w, h] = [CARD_W, n.h];
        const spots: Array<[number, number]> = [
          [28, -h - 16], [28, 16], [-28 - w, -h - 16], [-28 - w, 16], [32, -h / 2], [-32 - w, -h / 2],
          [28, h * 0.7 + 24], [-28 - w, h * 0.7 + 24], [28, -1.7 * h - 24], [-28 - w, -1.7 * h - 24],
        ];
        for (const [dx, dy] of spots) {
          const b: Box = [x + dx - 4, y + dy - 4, x + dx + w + 4, y + dy + h + 4];
          if (!inFrame(b) || hits(b, boxes)) continue;
          boxes.push(b);
          keep(n, x, y, dx, dy);
          cards.push({ n, m });
          break;
        }
      }
    this.cards = cards;

    let room = this.phone() ? 5 : 12;
    const named = new Set<string>();
    for (const m of marks) {
      if (room <= 0 && m.kind === 'event') break;
      if (pinned.has(m.key)) continue;
      const p = onPaper(m.at, m.alt);
      if (!p || p.x < 0 || p.x > c.w || p.y < 0 || p.y > c.h) continue;
      const cls = `m-label${m.kind === 'event' ? '' : ` is-${m.kind}`}${m.severe ? ' is-severe' : ''}`;
      const n = this.node(`mark:${m.key}`, 'button', cls, m.key, `${m.name}|${m.count}`, (el) => {
        const b = document.createElement('b');
        b.textContent = m.count.toLocaleString('en');
        el.replaceChildren(document.createTextNode(m.name), b);
      }, m.at, m.alt);
      // 24px apart, so each is a fair target
      const right: Box = [p.x + 4, p.y - 12, p.x + 4 + n.w, p.y + 12];
      if ((!inFrame(right) || hits(right, boxes)) && m.kind !== 'focus') continue;
      boxes.push(right);
      named.add(m.name);
      keep(n, p.x, p.y, 4, -n.h / 2);
      room--;
    }

    let cities = this.phone() ? 10 : 24;
    for (const t of names) {
      if (c.scale < t.from || named.has(t.name)) continue;
      if (t.kind === 'city' && cities <= 0) continue;
      const p = onPaper(t.at, 0);
      if (!p || p.vis < 0.08 || p.x < 0 || p.x > c.w || p.y < 0 || p.y > c.h) continue;
      const n = this.node(`name:${t.key}`, 'span', `m-name is-${t.kind}`, null, t.name, (el) => (el.textContent = t.name), t.at, 0);
      const dx = t.kind === 'city' ? 5 : -n.w / 2;
      const b: Box = [p.x + dx - 2, p.y - n.h / 2, p.x + dx + n.w + 2, p.y + n.h / 2];
      if (!inFrame(b) || hits(b, boxes)) continue;
      boxes.push(b);
      keep(n, p.x, p.y, dx, -n.h / 2);
      if (t.kind === 'city') cities--;
    }

    for (const [id, n] of this.nodes) {
      if (n.seen === round) continue;
      if (document.activeElement === n.el) continue;
      if (round - n.seen > 40) {
        n.el.remove();
        this.nodes.delete(id);
      } else n.el.hidden = true;
    }
    this.move(c);
  }

  private cards: Array<{ n: Node; m: Candidate }> = [];

  /** Follow the camera between layouts. */
  move(c: Camera) {
    for (const n of this.nodes.values()) {
      if (n.seen !== this.round) continue;
      const p = c.project(n.at[0], n.at[1], n.alt);
      const show = p.front && p.vis > 0;
      if (n.el.hidden === show) n.el.hidden = !show;
      if (show) n.el.style.transform = `translate(${Math.round(p.x + n.dx)}px, ${Math.round(p.y + n.dy)}px)`;
    }
    let d = '';
    for (const { n } of this.cards) {
      const p = c.project(n.at[0], n.at[1], n.alt);
      if (!p.front || p.vis <= 0) continue;
      const x = p.x + n.dx + (n.dx > 0 ? 0 : CARD_W);
      const y = Math.max(p.y + n.dy + 10, Math.min(p.y + n.dy + n.h - 10, p.y));
      d += `M${p.x.toFixed(1)} ${p.y.toFixed(1)}L${x.toFixed(1)} ${y.toFixed(1)}`;
    }
    let path = this.wires.firstElementChild;
    if (!path) this.wires.append((path = document.createElementNS('http://www.w3.org/2000/svg', 'path')));
    path.setAttribute('d', d);
  }

  /** Theme or font changed: measure again on the next layout. */
  reset() {
    for (const n of this.nodes.values()) n.text = '';
  }

  destroy() {
    this.root.remove();
    this.wires.remove();
  }
}
