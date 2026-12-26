import { describe, expect, it } from 'vitest';
import { budgetDecision, nextUtcMidnight, pacedAllowance, utcDay } from '../src/jobs/budget.js';
import { backoffMs } from '../src/jobs/queue.js';

const NOW = new Date('2026-10-23T22:15:00Z');

describe('budget gate', () => {
  it('is open below the ceiling', () => {
    expect(budgetDecision(0, 9000, NOW)).toEqual({ open: true, used: 0, ceiling: 9000, resumeAt: null, paced: false });
    expect(budgetDecision(8999.9, 9000, NOW).open).toBe(true);
  });
  it('closes at the ceiling and resumes at the next 00:00 UTC', () => {
    const d = budgetDecision(9000, 9000, NOW);
    expect(d.open).toBe(false);
    expect(d.resumeAt?.toISOString()).toBe('2026-10-24T00:00:00.000Z');
  });
  it('when paced, releases the ceiling evenly over the day after a head start', () => {
    const H = 3_600_000;
    expect(pacedAllowance(9000, new Date('2026-10-23T00:00:00Z'), H)).toBe(375);
    expect(pacedAllowance(9000, new Date('2026-10-23T11:00:00Z'), H)).toBe(4500);
    expect(pacedAllowance(9000, new Date('2026-10-23T23:30:00Z'), H)).toBe(9000);
    const at6 = new Date('2026-10-23T06:00:00Z'); // allowance 2625
    expect(budgetDecision(2600, 9000, at6, H).open).toBe(true);
    const d = budgetDecision(3000, 9000, at6, H);
    expect(d).toMatchObject({ open: false, paced: true });
    expect(d.resumeAt?.toISOString()).toBe('2026-10-23T07:00:00.000Z'); // 3000 is released at 08:00 - 1h head start
    expect(budgetDecision(9000, 9000, at6, H)).toMatchObject({ open: false, paced: false });
  });
  it('computes UTC days and midnights across month and year ends', () => {
    expect(utcDay(new Date('2026-10-23T23:59:59-05:00'))).toBe('2026-10-24');
    expect(nextUtcMidnight(new Date('2026-12-31T23:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(nextUtcMidnight(new Date('2026-10-24T00:00:00Z')).toISOString()).toBe('2026-10-25T00:00:00.000Z');
  });
});

describe('queue helpers', () => {
  it('backs off exponentially with a cap', () => {
    expect(backoffMs(1, 1000, 60_000)).toBe(1000);
    expect(backoffMs(2, 1000, 60_000)).toBe(2000);
    expect(backoffMs(5, 1000, 60_000)).toBe(16_000);
    expect(backoffMs(8, 1000, 60_000)).toBe(60_000);
  });
});
