/**
 * Checks citations while an answer streams. The model cites events as [123], sometimes [123, 456].
 * Ids it was not given are dropped, the rest come out as [123][456], and a citation is never
 * split across two pieces of text.
 */
export class CitationFilter {
  private held = '';
  private readonly used = new Set<number>();

  constructor(private readonly allowed: ReadonlySet<number>) {}

  /** Cited event ids, in the order they first appear. */
  get cited(): number[] {
    return [...this.used];
  }

  push(text: string): string {
    const all = (this.held + text).replace(/(\s*)\[([\d\s,;#]+)\]/g, (_, space: string, ids: string) => {
      const ok = [...new Set(ids.match(/\d+/g)?.map(Number))].filter((id) => this.allowed.has(id));
      for (const id of ok) this.used.add(id);
      return ok.length ? space + ok.map((id) => `[${id}]`).join('') : '';
    });
    // Hold back a citation that is still open, and the space before it in case the citation goes.
    const tail = all.search(/\s*(\[[\d\s,;#]{0,80})?$/);
    this.held = all.slice(tail);
    return all.slice(0, tail);
  }

  end(): string {
    const rest = this.held.replace(/\s*\[[\d\s,;#]*$/, '').trimEnd();
    this.held = '';
    return rest;
  }
}
