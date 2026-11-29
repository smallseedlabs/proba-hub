import { describe, expect, it } from 'vitest';
import { cellLifetimesFit, derivedDaily, normalizeCreateBudget, spendCapsFromGoalBudget } from './goal-budget.js';

describe('operator budget is the goal lifetime total', () => {
  it('treats budget.total as the lifetime and derives the daily cap', () => {
    const b = normalizeCreateBudget({ total: 10, currency: 'GBP' });
    expect(b).toEqual({ total: 10, daily: 1.42, currency: 'GBP' });
  });

  it('a legacy daily-only payload keeps daily as daily and derives lifetime (daily x 7)', () => {
    const b = normalizeCreateBudget({ daily: 10, currency: 'GBP' });
    expect(b).toEqual({ total: 70, daily: 10, currency: 'GBP' });
  });

  it('total wins when both are sent, and daily is re-derived from the total', () => {
    const b = normalizeCreateBudget({ total: 10, daily: 10, currency: 'GBP' }, 7);
    expect(b).toEqual({ total: 10, daily: 1.42, currency: 'GBP' });
  });

  it('the sum of cell lifetimes must not exceed the operator total', () => {
    expect(cellLifetimesFit([{ dailyBudget: 0.71 }, { dailyBudget: 0.71 }], 7, 10)).toBe(true);
    expect(cellLifetimesFit([{ dailyBudget: 5 }, { dailyBudget: 5 }], 7, 10)).toBe(false);
    expect(derivedDaily(10, 2)).toBe(5);
  });

  it('totalOnly goals do not pin dailyCap to total/7 so the brain can compress durationDays', () => {
    const b = normalizeCreateBudget({ total: 25, currency: 'GBP' })!;
    expect(spendCapsFromGoalBudget(b, { totalOnly: true })).toEqual({
      lifetimeCap: 25,
      dailyCap: 25,
      currency: 'GBP',
    });
  });
});
