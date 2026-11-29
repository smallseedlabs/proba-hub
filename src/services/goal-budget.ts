/** The amount the operator types when creating a goal is the lifetime TOTAL, not a daily cap. */
export const DEFAULT_RUN_DAYS = 7;

export function money(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Floor to 2dp so daily x days never exceeds the lifetime total by rounding. */
export function derivedDaily(total: number, days = DEFAULT_RUN_DAYS): number {
  const d = days >= 1 ? days : DEFAULT_RUN_DAYS;
  return Math.floor((total / d) * 100) / 100;
}

export type GoalBudget = { total: number; daily: number; currency: string };

/**
 * New creates send budget.total (the operator amount). budget.daily is derived
 * (total / days). A legacy payload with only daily keeps the old meaning (daily cap).
 */
export function normalizeCreateBudget(
  input: { daily?: number; total?: number; currency?: string } | null | undefined,
  days = DEFAULT_RUN_DAYS
): GoalBudget | null {
  if (!input) return null;
  const currency = typeof input.currency === 'string' && input.currency.trim() ? input.currency : 'USD';
  const runDays = days >= 1 ? days : DEFAULT_RUN_DAYS;
  if (typeof input.total === 'number' && Number.isFinite(input.total) && input.total > 0) {
    return { total: money(input.total), daily: derivedDaily(input.total, runDays), currency };
  }
  if (typeof input.daily === 'number' && Number.isFinite(input.daily) && input.daily > 0) {
    return { total: money(input.daily * runDays), daily: money(input.daily), currency };
  }
  return null;
}

/** Sum of each cell's lifetime (daily * days) must be <= the operator total. */
export function cellLifetimesFit(
  cells: Array<{ dailyBudget: number }>,
  days: number,
  total: number
): boolean {
  const sum = cells.reduce((s, c) => s + c.dailyBudget * days, 0);
  return money(sum) <= money(total) + 1e-9;
}

export function spendCapsFromGoalBudget(
  budget: GoalBudget,
  options?: { totalOnly?: boolean }
): { lifetimeCap: number; dailyCap: number; currency: string } {
  return {
    lifetimeCap: budget.total,
    dailyCap: options?.totalOnly ? budget.total : budget.daily,
    currency: budget.currency,
  };
}
