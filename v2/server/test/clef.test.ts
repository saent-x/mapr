import { describe, expect, it } from 'vitest';
import type { Queryable } from '../src/db.js';
import { ASK_ALL_FROM, CLEF_FLASH_NEURONS_PER_M, ClefTriager, readDetails, severityFrom, triageState } from '../src/triage/clef.js';
import type { TriageEvent } from '../src/triage/jobs.js';

const EV: TriageEvent = {
  id: 7,
  title: 'Fire at Jeddah container terminal',
  sourceCount: 2,
  pRelevant: 0.9,
  sources: [
    { title: 'Terminal fire in Jeddah', span: 'Two carriers paused berthing.' },
    { title: 'Fire at Jeddah container terminal', span: null },
  ],
};

function fakeDb() {
  const calls: unknown[][] = [];
  const q = { query: async (_sql: string, params: unknown[] = []) => (calls.push(params), { rows: [], rowCount: 0 }) } as unknown as Queryable;
  return { q, calls };
}

const YES = { relevant: { noul: 0.97 } };
const DETAILS = { category: { choice: 'maritime' }, severity: { probabilities: { '0': 0.05, '1': 0.2, '2': 0.6, '3': 0.15 } } };

/** Answers each call with the next of `answers`; records which questions were asked. */
function clef(...answers: object[]) {
  const asked: string[][] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    asked.push(Object.keys(JSON.parse(String(init.body)).questions));
    return Response.json({ success: true, result: { answers: answers.shift(), usage: { input_tokens: 1000 } } });
  }) as unknown as typeof fetch;
  return { asked, fetchImpl };
}

describe('severityFrom', () => {
  it('takes the highest level that is at least as likely as not', () => {
    // Real answers: 4,000 dead in an earthquake; rounding the mean (2.59) said "High".
    expect(severityFrom([0.0128, 0.0232, 0.3279, 0.6361])).toEqual({ severity: 4, conf: 0.6361 });
    expect(severityFrom([0.0147, 0.0479, 0.6082, 0.3292]).severity).toBe(3);
    expect(severityFrom([0.6641, 0.2918, 0.0345, 0.0096]).severity).toBe(1);
  });
});

describe('readDetails', () => {
  it('rejects an incomplete answer or an unknown category so the job retries', () => {
    expect(readDetails(DETAILS)).toEqual({ category: 'maritime', severity: 3, severityConf: 0.6 });
    expect(() => readDetails({ severity: DETAILS.severity })).toThrow('incomplete');
    expect(() => readDetails({ ...DETAILS, category: { choice: 'sports' } })).toThrow('incomplete');
    expect(() => readDetails({ ...DETAILS, severity: {} })).toThrow('incomplete');
  });
});

describe('triageState', () => {
  it('says everything once', () => {
    expect(triageState(EV)).toBe(
      'Fire at Jeddah container terminal\nTerminal fire in Jeddah. Two carriers paused berthing.\nReported by 2 outlets',
    );
  });
});

describe('ClefTriager', () => {
  const triager = (q: Queryable, fetchImpl: typeof fetch) => new ClefTriager(q, { accountId: 'acct', apiToken: 'tok', fetchImpl });

  it('asks everything at once when the event is probably relevant, and records the neurons', async () => {
    const { q, calls } = fakeDb();
    const { asked, fetchImpl } = clef({ ...YES, ...DETAILS });
    expect(await triager(q, fetchImpl).triage(EV)).toEqual({
      relevant: true, relevanceConf: 0.97, category: 'maritime', severity: 3, severityConf: 0.6,
    });
    expect(asked).toEqual([['relevant', 'category', 'severity']]);
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBeCloseTo((1000 / 1e6) * CLEF_FLASH_NEURONS_PER_M);
  });

  it('asks the one question first otherwise, and the rest only after a yes', async () => {
    const unlikely = { ...EV, pRelevant: ASK_ALL_FROM - 0.1 };
    const no = clef({ relevant: { noul: 0.1 } });
    expect(await triager(fakeDb().q, no.fetchImpl).triage(unlikely)).toEqual({
      relevant: false, relevanceConf: 0.9, category: null, severity: null, severityConf: null,
    });
    expect(no.asked).toEqual([['relevant']]);

    const yes = clef(YES, DETAILS);
    expect(await triager(fakeDb().q, yes.fetchImpl).triage({ ...EV, pRelevant: null })).toMatchObject({ relevant: true, severity: 3 });
    expect(yes.asked).toEqual([['relevant'], ['category', 'severity']]);
  });

  it('throws on an error answer so the job is retried', async () => {
    const { q, calls } = fakeDb();
    const fetchImpl = (async () => Response.json({ success: false, errors: [{ message: 'quota' }] })) as typeof fetch;
    await expect(triager(q, fetchImpl).triage(EV)).rejects.toThrow('quota');
    expect(calls).toHaveLength(0);
  });
});
