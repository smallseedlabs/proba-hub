import { describe, expect, it } from 'vitest';
import { DEFAULT_REBALANCE, planRebalance, type RebalanceCell } from './rebalance.js';

const cell = (id: string, platform: string, daily: number, m: { impressions: number; clicks: number; spend: number }, state: RebalanceCell['state'] = 'live'): RebalanceCell => ({
  probaCampaignId: id, platform, state, dailyBudget: daily, metrics: { ...m, conversions: 0 },
});
const total = (moves: ReturnType<typeof planRebalance>['moves'], start: Record<string, number>) => {
  const b = { ...start };
  for (const m of moves) {
    if (m.kind === 'set_budget') b[m.probaCampaignId] = m.to;
    if (m.kind === 'pause') delete b[m.probaCampaignId];
  }
  return Object.values(b).reduce((a, x) => a + x, 0);
};

describe('goal optimiser (rebalance)', () => {
  it('moves budget from the weaker cell to the stronger one, never above the ceiling', () => {
    const cells = [cell('m', 'meta', 5, { impressions: 2000, clicks: 40, spend: 5 }), cell('r', 'reddit', 10, { impressions: 2000, clicks: 10, spend: 5 })];
    const { moves } = planRebalance({ cells, metric: 'clicks', ceiling: 15 });
    expect(moves).toEqual([
      expect.objectContaining({ kind: 'set_budget', probaCampaignId: 'r', from: 10, to: 6 }),
      expect.objectContaining({ kind: 'set_budget', probaCampaignId: 'm', from: 5, to: 9 }),
    ]);
    expect(total(moves, { m: 5, r: 10 })).toBeLessThanOrEqual(15);
    // a tighter ceiling bounds the raise
    const tight = planRebalance({ cells, metric: 'clicks', ceiling: 12 }).moves;
    expect(total(tight, { m: 5, r: 10 })).toBeLessThanOrEqual(12);
  });

  it('a raise never more than doubles a cell and never takes the total above the ceiling', () => {
    const cells = [cell('m', 'meta', 5, { impressions: 2000, clicks: 50, spend: 5 }), cell('r', 'reddit', 20, { impressions: 2000, clicks: 5, spend: 5 })];
    const { moves } = planRebalance({ cells, metric: 'clicks', ceiling: 100 });
    const raise = moves.find((m) => m.kind === 'set_budget' && m.probaCampaignId === 'm');
    expect(raise).toMatchObject({ to: 10 });
    expect(total(moves, { m: 5, r: 20 })).toBeLessThanOrEqual(25);
    for (const ceiling of [10, 13, 17, 25]) {
      expect(total(planRebalance({ cells, metric: 'clicks', ceiling }).moves, { m: 5, r: 20 })).toBeLessThanOrEqual(Math.max(ceiling, 17));
    }
  });

  it('does nothing before every cell has the minimum data, or when cells are close', () => {
    const early = [cell('m', 'meta', 5, { impressions: 100, clicks: 9, spend: 1 }), cell('r', 'reddit', 5, { impressions: 2000, clicks: 1, spend: 5 })];
    expect(planRebalance({ cells: early, metric: 'clicks', ceiling: 10 }).moves).toEqual([]);
    const close = [cell('m', 'meta', 5, { impressions: 2000, clicks: 10, spend: 5 }), cell('r', 'reddit', 5, { impressions: 2000, clicks: 9, spend: 5 })];
    expect(planRebalance({ cells: close, metric: 'clicks', ceiling: 10 }).moves).toEqual([]);
  });

  it('cuts a weaker cell below the old £5 floor (no invented per-cell minimum) and moves the room to the stronger one', () => {
    const cells = [cell('m', 'meta', 5, { impressions: 2000, clicks: 40, spend: 5 }), cell('r', 'reddit', 5, { impressions: 2000, clicks: 5, spend: 5 })];
    expect(planRebalance({ cells, metric: 'clicks', ceiling: 10 }).moves).toEqual([
      expect.objectContaining({ kind: 'set_budget', probaCampaignId: 'r', from: 5, to: 3 }),
      expect.objectContaining({ kind: 'set_budget', probaCampaignId: 'm', from: 5, to: 7 }),
    ]);
  });

  it('pauses a much weaker cell only when a configured minCellDaily is already reached', () => {
    const cells = [cell('m', 'meta', 5, { impressions: 2000, clicks: 40, spend: 5 }), cell('r', 'reddit', 5, { impressions: 2000, clicks: 5, spend: 5 })];
    expect(planRebalance({ cells, metric: 'clicks', ceiling: 10, config: { ...DEFAULT_REBALANCE, minCellDaily: 5 } }).moves).toEqual([
      expect.objectContaining({ kind: 'pause', probaCampaignId: 'r' }),
      expect.objectContaining({ kind: 'set_budget', probaCampaignId: 'm', from: 5, to: 10 }),
    ]);
  });

  it('pauses a cell the platform rejected and keeps the rest', () => {
    const cells = [cell('m', 'meta', 5, { impressions: 10, clicks: 0, spend: 0 }), cell('r', 'reddit', 5, { impressions: 0, clicks: 0, spend: 0 }, 'rejected')];
    expect(planRebalance({ cells, metric: 'clicks', ceiling: 10 }).moves).toEqual([expect.objectContaining({ kind: 'pause', probaCampaignId: 'r' })]);
  });

  it('staged rollout: expands to the next platform only after the first stage has data and results, within the ceiling', () => {
    const deferred = [{ platform: 'reddit', dailyBudget: 5 }];
    const early = [cell('m', 'meta', 5, { impressions: 100, clicks: 2, spend: 1 })];
    expect(planRebalance({ cells: early, metric: 'clicks', ceiling: 10, deferred }).moves).toEqual([]);
    const ready = [cell('m', 'meta', 5, { impressions: 1500, clicks: 20, spend: 4 })];
    expect(planRebalance({ cells: ready, metric: 'clicks', ceiling: 10, deferred }).moves).toEqual([expect.objectContaining({ kind: 'expand', platform: 'reddit', dailyBudget: 5 })]);
    expect(planRebalance({ cells: ready, metric: 'clicks', ceiling: 8, deferred }).moves).toEqual([]);
    const noResults = [cell('m', 'meta', 5, { impressions: 1500, clicks: 0, spend: 4 })];
    expect(planRebalance({ cells: noResults, metric: 'clicks', ceiling: 10, deferred }).moves).toEqual([]);
  });

  it('staged rollout: a rejected first stage starts the next platform', () => {
    const cells = [cell('m', 'meta', 5, { impressions: 0, clicks: 0, spend: 0 }, 'rejected')];
    const { moves } = planRebalance({ cells, metric: 'clicks', ceiling: 10, deferred: [{ platform: 'reddit', dailyBudget: 5 }] });
    expect(moves.map((m) => m.kind)).toEqual(['pause', 'expand']);
  });

  it('never raises or expands when the goal is already above its ceiling', () => {
    const cells = [cell('m', 'meta', 8, { impressions: 2000, clicks: 40, spend: 5 }), cell('r', 'reddit', 8, { impressions: 2000, clicks: 30, spend: 5 })];
    const { moves } = planRebalance({ cells, metric: 'clicks', ceiling: 10, deferred: [{ platform: 'x', dailyBudget: 5 }] });
    expect(moves.every((m) => m.kind === 'pause' || (m.kind === 'set_budget' && m.to < m.from))).toBe(true);
  });
});
