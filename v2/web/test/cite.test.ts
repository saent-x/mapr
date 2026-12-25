import { describe, expect, it } from 'vitest';
import { CitationFilter } from '../src/cite';

const run = (pieces: string[], allowed = [1, 22, 333]) => {
  const f = new CitationFilter(new Set(allowed));
  const out = [...pieces.map((p) => f.push(p)), f.end()];
  return { out, text: out.join(''), cited: f.cited };
};

describe('CitationFilter', () => {
  it('keeps known ids, splits lists and drops ids it was not given', () => {
    expect(run(['Fire in Izmir [1, 22]. Flood [99]. Both [333][1].'])).toMatchObject({ text: 'Fire in Izmir [1][22]. Flood. Both [333][1].', cited: [1, 22, 333] });
  });

  it('never splits a citation across pieces, however the model streams it', () => {
    const text = 'Fire in Izmir [22]. Flood [9, 333] now.';
    const r = run([...text]);
    expect(r.text).toBe('Fire in Izmir [22]. Flood [333] now.');
    expect(r.out.filter((p) => /[[\]]/.test(p))).toEqual([' [22]', ' [333]']);
  });

  it('leaves other brackets alone and drops a citation cut off at the end', () => {
    expect(run(['The [Houthi] movement [2']).text).toBe('The [Houthi] movement');
  });
});
