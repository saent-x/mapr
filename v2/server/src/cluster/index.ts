// The active events, in memory. Clustering asks one question of them (which event is this article
// most like?), 20k times a day over ~25k events: a scan of a flat Float32Array answers in ~15 ms and
// needs no vector index on disk. Postgres stays the record; this is rebuilt from it at start.

import { fromHalfvec, type Queryable } from '../db.js';
import { EMBED_DIM } from '../embed/client.js';

export interface ClusterParams {
  /** Minimum mean similarity between the article and the event's articles. */
  threshold: number;
  /** An event with no new article for this long is over. */
  windowHours: number;
  /** An event takes in articles for this long after it began; what follows is a new event. */
  maxAgeHours: number;
}

/** How fast older articles stop counting towards what an event is about. */
export const DECAY_HOURS = 24;
/**
 * One outlet's articles resemble each other whatever they are about (datelines, house style, one
 * country), so a further report from an outlet the event already has must be this much closer.
 */
export const SAME_OUTLET = 0.1;
/** Two events that grew into one story become one event at this much above the threshold. */
export const MERGE_MARGIN = 0.04;

interface Active {
  id: number;
  slot: number;
  /** Decayed number of vectors behind `sum`. */
  weight: number;
  first: number;
  last: number;
  outlets: Set<string>;
}

export interface Match {
  eventId: number;
  similarity: number;
}

/** What is stored on the event row: unit centroid, and how tight the event is (1 = identical articles). */
export interface EventVector {
  centroid: Float32Array;
  cohesion: number;
  weight: number;
}

const HOUR = 3_600_000;

const within = (a: Set<string>, b: Set<string>) => a.size <= b.size && [...a].every((x) => b.has(x));

export class EventIndex {
  private sums: Float32Array;
  private readonly events = new Map<number, Active>();
  private readonly free: number[] = [];
  private used = 0;

  constructor(
    private readonly p: ClusterParams,
    private readonly dim = EMBED_DIM,
    capacity = 1024,
  ) {
    this.sums = new Float32Array(capacity * dim);
  }

  get size(): number {
    return this.events.size;
  }

  private slot(): number {
    const f = this.free.pop();
    if (f !== undefined) return f;
    if ((this.used + 1) * this.dim > this.sums.length) {
      const grown = new Float32Array(this.sums.length * 2);
      grown.set(this.sums);
      this.sums = grown;
    }
    return this.used++;
  }

  /** Dot product of an event's sum with `v`, read from offset `from`. */
  private dot(e: Active, v: Float32Array, from = 0): number {
    const { sums, dim } = this;
    const o = e.slot * dim;
    let dot = 0;
    for (let i = 0; i < dim; i += 4) {
      dot += sums[o + i]! * v[from + i]! + sums[o + i + 1]! * v[from + i + 1]! + sums[o + i + 2]! * v[from + i + 2]! + sums[o + i + 3]! * v[from + i + 3]!;
    }
    return dot;
  }

  /**
   * The event whose articles are most similar to `vec` on average, if similar enough.
   *
   * The mean is taken over the articles, not over a normalised centroid: a centroid of many loosely
   * related articles points at their common topic and scores high against anything on it, so it keeps
   * growing ("war in Yemen"). The mean similarity of a loose event stays low, so it stops.
   */
  nearest(vec: ArrayLike<number>, at: number, outlet: string): Match | null {
    const v = vec instanceof Float32Array ? vec : Float32Array.from(vec);
    let best: Match | null = null;
    for (const e of this.events.values()) {
      if (Math.abs(at - e.last) > this.p.windowHours * HOUR || at - e.first > this.p.maxAgeHours * HOUR) continue;
      const similarity = this.dot(e, v) / e.weight - (e.outlets.has(outlet) ? SAME_OUTLET : 0);
      if (similarity >= (best?.similarity ?? this.p.threshold)) best = { eventId: e.id, similarity };
    }
    return best;
  }

  /** The other event that tells the same story: events split when their first reports had little in common. */
  twin(eventId: number): Match | null {
    const a = this.events.get(eventId);
    if (!a) return null;
    let best: Match | null = null;
    for (const b of this.events.values()) {
      if (b === a || Math.abs(a.last - b.last) > this.p.windowHours * HOUR) continue;
      if (Math.max(a.last, b.last) - Math.min(a.first, b.first) > this.p.maxAgeHours * HOUR) continue;
      let similarity = this.dot(b, this.sums, a.slot * this.dim) / (a.weight * b.weight);
      if (similarity < (best?.similarity ?? this.p.threshold + MERGE_MARGIN)) continue;
      if (within(a.outlets, b.outlets) || within(b.outlets, a.outlets)) similarity -= SAME_OUTLET;
      if (similarity >= (best?.similarity ?? this.p.threshold + MERGE_MARGIN)) best = { eventId: b.id, similarity };
    }
    return best;
  }

  /** Vector state of the event with `vec` added at time `at`. Changes nothing: commit() does, once the row is saved. */
  preview(eventId: number | null, vec: ArrayLike<number>, at: number): EventVector {
    const e = eventId === null ? undefined : this.events.get(eventId);
    return this.combine(e ? [e] : [], Float32Array.from(vec), at);
  }

  /** Vector state of two events as one. Changes nothing: merge() does. */
  previewMerge(a: number, b: number): EventVector {
    const es = [this.events.get(a)!, this.events.get(b)!];
    return this.combine(es, null, Math.max(es[0]!.last, es[1]!.last));
  }

  /** Decay the events' sums to time `at`, add them up with one more vector, and normalise. */
  private combine(events: Active[], vec: Float32Array | null, at: number): EventVector {
    const sum = vec ?? new Float32Array(this.dim);
    let weight = vec ? 1 : 0;
    for (const e of events) {
      const f = Math.exp(-Math.max(0, at - e.last) / (DECAY_HOURS * HOUR));
      const o = e.slot * this.dim;
      for (let i = 0; i < this.dim; i++) sum[i]! += this.sums[o + i]! * f;
      weight += e.weight * f;
    }
    let n = 0;
    for (const x of sum) n += x * x;
    n = Math.sqrt(n);
    if (n > 0) for (let i = 0; i < this.dim; i++) sum[i]! /= n;
    return { centroid: sum, cohesion: n / weight, weight };
  }

  /** Record the saved state of an event that took in reports from `outlets` at time `at`. */
  commit(eventId: number, v: EventVector, at: number, outlets: Iterable<string>): void {
    let e = this.events.get(eventId);
    if (!e) {
      e = { id: eventId, slot: this.slot(), weight: 0, first: at, last: at, outlets: new Set() };
      this.events.set(eventId, e);
    }
    const scale = v.cohesion * v.weight;
    const o = e.slot * this.dim;
    for (let i = 0; i < this.dim; i++) this.sums[o + i] = v.centroid[i]! * scale;
    e.weight = v.weight;
    e.first = Math.min(e.first, at);
    e.last = Math.max(e.last, at);
    for (const x of outlets) e.outlets.add(x);
  }

  /** Record that `from` became part of `into`. */
  merge(into: number, from: number, v: EventVector): void {
    const b = this.events.get(from)!;
    this.commit(into, v, b.first, b.outlets);
    this.commit(into, v, b.last, []);
    this.drop(from);
  }

  drop(eventId: number): void {
    const e = this.events.get(eventId);
    if (!e) return;
    this.events.delete(eventId);
    this.free.push(e.slot);
  }

  /** Drop events that no article can join any more. */
  prune(now = Date.now()): void {
    for (const e of this.events.values()) {
      if (now - e.last > this.p.windowHours * HOUR || now - e.first > this.p.maxAgeHours * HOUR) this.drop(e.id);
    }
  }

  /** Load the events that can still take articles. */
  static async load(q: Queryable, p: ClusterParams): Promise<EventIndex> {
    const ix = new EventIndex(p);
    let after = 0;
    for (;;) {
      const r = await q.query<{ id: string; first_seen: Date; last_seen: Date; cohesion: number | null; w: number; v: Buffer; outlets: string[] }>(
        `SELECT id, first_seen, last_seen, cohesion, coalesce(vec_weight, least(article_count, 20)) AS w, halfvec_send(centroid) AS v,
                ARRAY(SELECT DISTINCT outlet FROM event_sources WHERE event_id = e.id) AS outlets
         FROM events e
         WHERE id > $1 AND centroid IS NOT NULL
           AND last_seen > now() - make_interval(hours => $2) AND first_seen > now() - make_interval(hours => $3)
         ORDER BY id LIMIT 2000`,
        [after, p.windowHours, p.maxAgeHours],
      );
      for (const x of r.rows) {
        const id = Number(x.id);
        const weight = Math.max(1, x.w);
        // Events from before cohesion was stored: assume members that just clear the threshold.
        const cohesion = x.cohesion ?? Math.sqrt((1 + (weight - 1) * p.threshold) / weight);
        const v = { centroid: fromHalfvec(x.v), cohesion, weight };
        ix.commit(id, v, x.first_seen.getTime(), x.outlets);
        ix.commit(id, v, x.last_seen.getTime(), []);
        after = id;
      }
      if (r.rows.length < 2000) return ix;
    }
  }
}
