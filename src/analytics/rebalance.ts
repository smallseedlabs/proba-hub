/**
 * Goal optimiser: compares a goal's campaigns ("cells") on the goal metric and proposes moves.
 * Pure; no I/O. Every move it returns still goes through the approval policy (auto only under a
 * one-click grant's caps, otherwise an owner card) and through Ads, which re-checks the goal ledger.
 *
 * Invariants:
 * - Nothing moves before every compared cell has the minimum data (unknown is not zero).
 * - The total daily budget never goes above the ceiling (goal daily cap, and the grant total in one-click).
 * - A raise only goes to the stronger cell, and only into headroom under the ceiling (budget a cut or pause freed,
 *   or room the grant/goal already allows); it never takes the total above the ceiling.
 * - A raise is at most double the current daily budget; a cut never goes below a configured minCellDaily (default 0 — no invented floor).
 * - A cell the platform rejected is paused; its budget is not re-used here.
 * - A staged plan expands to its next cell only after the live cells have the minimum data and results.
 */

import type { MetricTotals } from './rules.js';

export type GoalMetric = 'clicks' | 'ctr' | 'cpc' | 'landing_page_views' | 'signups' | 'conversions';

export interface RebalanceCell {
  probaCampaignId: string;
  platform: string;
  /** live = delivering or able to; paused = not spending; rejected = the platform refused it. */
  state: 'live' | 'paused' | 'rejected';
  dailyBudget: number | null;
  metrics?: MetricTotals;
}

export interface RebalanceConfig {
  minImpressions: number;
  minSpend: number;
  minCellDaily: number;
  /** Cut the loser when its score is below this fraction of the winner's. */
  cutBelow: number;
  /** Pause the loser (instead of cutting) when below this fraction and already at the minimum budget. */
  pauseBelow: number;
}

export const DEFAULT_REBALANCE: RebalanceConfig = { minImpressions: 300, minSpend: 2, minCellDaily: 0, cutBelow: 0.8, pauseBelow: 0.5 };

export type RebalanceMove =
  | { kind: 'pause'; probaCampaignId: string; platform: string; reason: string }
  | { kind: 'set_budget'; probaCampaignId: string; platform: string; from: number; to: number; reason: string }
  | { kind: 'expand'; platform: string; dailyBudget: number; reason: string };

export interface DeferredCell {
  platform: string;
  dailyBudget: number;
}

const money = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Results per pound (or per impression for ctr); higher is better. Null when unknown. */
export function cellScore(metric: GoalMetric, m: MetricTotals | undefined): number | null {
  if (!m) return null;
  const spend = num(m.spend);
  const clicks = num(m.clicks);
  const impressions = num(m.impressions);
  const conversions = num(m.conversions);
  if (metric === 'ctr') return clicks !== null && impressions ? clicks / impressions : null;
  if ((metric === 'signups' || metric === 'conversions') && conversions !== null && conversions > 0 && spend) return conversions / spend;
  // clicks / cpc / landing_page_views (and conversion goals with no conversions yet): clicks per unit spend.
  return clicks !== null && spend ? clicks / spend : null;
}

export function hasMinData(cell: RebalanceCell, cfg: RebalanceConfig): boolean {
  const imp = num(cell.metrics?.impressions);
  const spend = num(cell.metrics?.spend);
  return imp !== null && spend !== null && imp >= cfg.minImpressions && spend >= cfg.minSpend;
}

export function planRebalance(input: {
  cells: RebalanceCell[];
  metric: GoalMetric;
  /** Max total daily across the goal's live cells (min of goal daily cap and, in one-click, the grant total). */
  ceiling: number;
  deferred?: DeferredCell[];
  config?: RebalanceConfig;
}): { moves: RebalanceMove[]; reason: string } {
  const cfg = input.config ?? DEFAULT_REBALANCE;
  const moves: RebalanceMove[] = [];
  const notes: string[] = [];

  for (const c of input.cells) {
    if (c.state === 'rejected') {
      moves.push({ kind: 'pause', probaCampaignId: c.probaCampaignId, platform: c.platform, reason: `${c.platform} rejected this campaign; paused, other cells keep running` });
    }
  }
  const live = input.cells.filter((c) => c.state === 'live' && typeof c.dailyBudget === 'number' && c.dailyBudget > 0);
  const rejectedAll = input.cells.length > 0 && input.cells.every((c) => c.state === 'rejected');
  const budgets = new Map(live.map((c) => [c.probaCampaignId, c.dailyBudget as number]));
  const liveTotal = () => money([...budgets.values()].reduce((a, b) => a + b, 0));

  const ready = live.filter((c) => hasMinData(c, cfg) && cellScore(input.metric, c.metrics) !== null);
  if (live.length >= 2 && ready.length === live.length) {
    const scored = ready.map((c) => ({ c, s: cellScore(input.metric, c.metrics) as number })).sort((a, b) => b.s - a.s);
    const win = scored[0]!;
    const lose = scored[scored.length - 1]!;
    const ratio = win.s > 0 ? lose.s / win.s : 1;
    if (win.s <= 0) notes.push('no results on any cell yet');
    else if (ratio >= cfg.cutBelow) notes.push(`cells within ${Math.round((1 - cfg.cutBelow) * 100)}% of each other; no move`);
    else {
      const loseDaily = budgets.get(lose.c.probaCampaignId)!;
      const winDaily = budgets.get(win.c.probaCampaignId)!;
      const why = `${input.metric}: ${win.c.platform} ${win.s.toFixed(3)} vs ${lose.c.platform} ${lose.s.toFixed(3)}`;
      const cutTo = Math.max(cfg.minCellDaily, money(loseDaily * 0.6));
      if (cutTo < loseDaily) {
        budgets.set(lose.c.probaCampaignId, cutTo);
        moves.push({ kind: 'set_budget', probaCampaignId: lose.c.probaCampaignId, platform: lose.c.platform, from: loseDaily, to: cutTo, reason: `cut the weaker cell (${why})` });
      } else if (ratio < cfg.pauseBelow) {
        budgets.delete(lose.c.probaCampaignId);
        moves.push({ kind: 'pause', probaCampaignId: lose.c.probaCampaignId, platform: lose.c.platform, reason: `paused the weaker cell at its minimum budget (${why})` });
      } else notes.push(`weaker cell already at the minimum ${cfg.minCellDaily}/day`);
      if (moves.length > 0 || ratio < cfg.cutBelow) {
        const others = liveTotal() - (budgets.get(win.c.probaCampaignId) ?? 0);
        const to = money(Math.min(winDaily * 2, input.ceiling - others));
        if (to > winDaily) {
          budgets.set(win.c.probaCampaignId, to);
          moves.push({ kind: 'set_budget', probaCampaignId: win.c.probaCampaignId, platform: win.c.platform, from: winDaily, to, reason: `moved freed budget to the stronger cell (${why})` });
        }
      }
    }
  } else if (live.length >= 2) notes.push('waiting for minimum data on every cell');

  const next = input.deferred?.[0];
  if (next) {
    const stageReady = live.length > 0 && live.every((c) => hasMinData(c, cfg)) && live.some((c) => (cellScore(input.metric, c.metrics) ?? 0) > 0);
    const room = money(input.ceiling - liveTotal());
    if ((stageReady || rejectedAll) && next.dailyBudget <= room + 1e-9) {
      moves.push({ kind: 'expand', platform: next.platform, dailyBudget: next.dailyBudget, reason: rejectedAll ? 'first-stage platform rejected the campaign; starting the next platform' : 'first stage has enough data and results; expanding to the next platform' });
    } else if (stageReady) notes.push(`expansion waits: ${next.platform} needs ${next.dailyBudget}/day, room is ${room}`);
  }

  if (money(liveTotal()) > money(input.ceiling) + 1e-9) {
    // Never raise anything when the goal is already above its ceiling.
    return { moves: moves.filter((m) => !(m.kind === 'set_budget' && m.to > m.from) && m.kind !== 'expand'), reason: 'live total above the ceiling; only cuts and pauses' };
  }
  return { moves, reason: notes.join('; ') || (moves.length ? 'moves proposed' : 'nothing to do') };
}
