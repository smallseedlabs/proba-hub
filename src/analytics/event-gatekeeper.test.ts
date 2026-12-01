import { describe, expect, it, vi } from 'vitest';
import {
  EventGatekeeper,
  GOAL_COOLDOWN_MS,
  MAX_AUTONOMOUS_WAKES_PER_DAY,
  evaluateGatekeeperEvent,
  type GatekeeperState,
} from './event-gatekeeper.js';
import { buildEpisodeSummaryText, emitEpisodeSummaryAudit, EPISODE_SUMMARY_MAX_CHARS } from './service.js';
import { extractPlatformMinimum } from '../services/execution-feedback.js';
import type { HubAudit } from '../audit/service.js';

const GOAL_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const THREAD_ID = '33333333-3333-4333-8333-333333333333';

describe('evaluateGatekeeperEvent', () => {
  it('wakes immediately on campaign.refused and provider_refused for ads.create_campaign', () => {
    const now = new Date('2026-11-30T10:00:00.000Z');
    const refused = evaluateGatekeeperEvent(
      { action: ['campaign', 'refused'].join('.'), goalId: GOAL_ID, userId: USER_ID, threadId: THREAD_ID },
      {},
      now
    );
    expect(refused.wake).toBe(true);
    expect(refused.signalKind).toBe('handle_execution_feedback');
    expect(refused.reason).toBe('campaign_refused');

    const toolRefused = evaluateGatekeeperEvent(
      {
        action: 'tool.failed',
        goalId: GOAL_ID,
        userId: USER_ID,
        errorCode: 'provider_refused',
        details: { tool: 'ads.create_campaign', platform: 'reddit' },
      },
      {},
      now
    );
    expect(toolRefused.wake).toBe(true);
    expect(toolRefused.signalKind).toBe('handle_execution_feedback');

    const otherToolRefused = evaluateGatekeeperEvent(
      {
        action: 'tool.failed',
        goalId: GOAL_ID,
        userId: USER_ID,
        errorCode: 'provider_refused',
        details: { tool: 'ads.pause_campaign' },
      },
      {},
      now
    );
    expect(otherToolRefused.wake).toBe(false);
  });

  it('wakes immediately on watchdog.paused and goal.budget_exhausted', () => {
    const now = new Date('2026-11-30T10:00:00.000Z');
    const watchdog = evaluateGatekeeperEvent(
      { action: 'watchdog.paused', goalId: GOAL_ID, userId: USER_ID },
      {},
      now
    );
    expect(watchdog.wake).toBe(true);
    expect(watchdog.signalKind).toBe('autonomous_signal');
    expect(watchdog.reason).toBe('watchdog_paused');

    const exhausted = evaluateGatekeeperEvent(
      { action: ['goal', 'budget_exhausted'].join('.'), goalId: GOAL_ID, userId: USER_ID },
      {},
      now
    );
    expect(exhausted.wake).toBe(true);
    expect(exhausted.signalKind).toBe('autonomous_signal');
    expect(exhausted.reason).toBe('goal_budget_exhausted');
  });

  it('wakes on spend crossing 25%, 50%, 75% of goalTotal without re-firing the same milestone', () => {
    let state: GatekeeperState = {};
    const t0 = new Date('2026-11-30T00:00:00.000Z');

    // 20% spend -> no wake
    const r0 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { spend: 20, goalTotal: 100 } },
      state,
      t0
    );
    expect(r0.wake).toBe(false);
    state = r0.nextState;

    // 26% spend -> crosses 25%
    const t1 = new Date(t0.getTime() + 10_000);
    const r1 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { spend: 26, goalTotal: 100 } },
      state,
      t1
    );
    expect(r1.wake).toBe(true);
    expect(r1.reason).toBe('spend_milestone_25');
    state = r1.nextState;

    // 30% spend after cooldown -> does NOT re-fire 25%
    const t2 = new Date(t1.getTime() + GOAL_COOLDOWN_MS + 1000);
    const r2 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { spend: 30, goalTotal: 100 } },
      state,
      t2
    );
    expect(r2.wake).toBe(false);
    state = r2.nextState;

    // 55% spend -> crosses 50%
    const r3 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { spend: 55, goalTotal: 100 } },
      state,
      t2
    );
    expect(r3.wake).toBe(true);
    expect(r3.reason).toBe('spend_milestone_50');
    state = r3.nextState;

    // 76% spend after cooldown -> crosses 75%
    const t3 = new Date(t2.getTime() + GOAL_COOLDOWN_MS + 1000);
    const r4 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { spend: 76, goalTotal: 100 } },
      state,
      t3
    );
    expect(r4.wake).toBe(true);
    expect(r4.reason).toBe('spend_milestone_75');
  });

  it('wakes once when impressions cross 300+, on >= 25% CTR drop, and on >= 30% CPC rise', () => {
    let state: GatekeeperState = {};
    const t0 = new Date('2026-11-30T00:00:00.000Z');

    // Establish baseline: 100 impressions, 10 clicks (CTR=0.10), spend=10 (CPC=1.00)
    const r0 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 100, clicks: 10, spend: 10 } },
      state,
      t0
    );
    expect(r0.wake).toBe(false);
    state = r0.nextState;

    // Cross 300 impressions
    const t1 = new Date(t0.getTime() + 60_000);
    const r1 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 320, clicks: 30, spend: 30 } },
      state,
      t1
    );
    expect(r1.wake).toBe(true);
    expect(r1.reason).toBe('impressions_300');
    state = r1.nextState;

    // CTR drops 30% (0.10 -> 0.07) after cooldown
    const t2 = new Date(t1.getTime() + GOAL_COOLDOWN_MS + 1000);
    const r2 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 500, clicks: 35, spend: 35 } },
      state,
      t2
    );
    expect(r2.wake).toBe(true);
    expect(r2.reasons).toContain('ctr_drop');
    state = r2.nextState;

    // CPC rises 35% (1.00 -> 1.35) after cooldown
    const t3 = new Date(t2.getTime() + GOAL_COOLDOWN_MS + 1000);
    const r3 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 600, clicks: 60, spend: 81 } },
      state,
      t3
    );
    expect(r3.wake).toBe(true);
    expect(r3.reasons).toContain('cpc_rise');
  });

  it('enforces 2-hour per-goal cooldown and maxAutonomousWakesPerDay = 8', () => {
    expect(MAX_AUTONOMOUS_WAKES_PER_DAY).toBe(8);
    let state: GatekeeperState = {};
    const t0 = new Date('2026-11-30T00:00:00.000Z');

    // First wake: impressions 300+
    const r1 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 350, clicks: 35, spend: 10, goalTotal: 100 } },
      state,
      t0
    );
    expect(r1.wake).toBe(true);
    state = r1.nextState;

    // Within 2 hours: spend crosses 25%, suppressed by goal_cooldown
    const tWithin = new Date(t0.getTime() + GOAL_COOLDOWN_MS - 10_000);
    const r2 = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 400, clicks: 40, spend: 30, goalTotal: 100 } },
      state,
      tWithin
    );
    expect(r2.wake).toBe(false);
    expect(r2.reason).toBe('goal_cooldown');

    // At 8 wakes on same UTC day -> 9th metric wake blocked by daily_wake_limit
    const dayKey = t0.toISOString().slice(0, 10);
    const cappedState: GatekeeperState = {
      [GOAL_ID]: {
        lastWakeAtMs: t0.getTime(),
        wakesDayKey: dayKey,
        wakesToday: MAX_AUTONOMOUS_WAKES_PER_DAY,
        baselineCtr: 0.1,
      },
    };
    const tAfterCooldownSameDay = new Date(t0.getTime() + GOAL_COOLDOWN_MS + 1000);
    const rCap = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 400, clicks: 20, spend: 10 } },
      cappedState,
      tAfterCooldownSameDay
    );
    expect(rCap.wake).toBe(false);
    expect(rCap.reason).toBe('daily_wake_limit');

    // Next UTC day -> counter resets and wake is allowed
    const nextDay = new Date('2026-12-01T01:00:00.000Z');
    const rNextDay = evaluateGatekeeperEvent(
      { action: 'metrics.ingested', goalId: GOAL_ID, userId: USER_ID, details: { impressions: 400, clicks: 20, spend: 10 } },
      cappedState,
      nextDay
    );
    expect(rNextDay.wake).toBe(true);
  });
});

describe('EventGatekeeper stream entry processing', () => {
  it('invokes onWake only when evaluateGatekeeperEvent returns wake=true', async () => {
    const onWake = vi.fn().mockResolvedValue(undefined);
    const gk = new EventGatekeeper({
      onWake,
      enrichGoalTotal: async () => 100,
    });

    await gk.processStreamEntry({ data: 'not-json' });
    expect(onWake).not.toHaveBeenCalled();

    await gk.processStreamEntry({
      data: JSON.stringify({
        action: 'metrics.ingested',
        goalId: GOAL_ID,
        userId: USER_ID,
        details: { spend: 10, impressions: 50 },
      }),
    });
    expect(onWake).not.toHaveBeenCalled();

    await gk.processStreamEntry({
      data: JSON.stringify({
        action: 'metrics.ingested',
        goalId: GOAL_ID,
        userId: USER_ID,
        details: { spend: 30, impressions: 50 },
      }),
    });
    expect(onWake).toHaveBeenCalledTimes(1);
    expect(onWake.mock.calls[0]?.[0]).toMatchObject({
      wake: true,
      signalKind: 'autonomous_signal',
      reason: 'spend_milestone_25',
      goalId: GOAL_ID,
    });
  });
});

describe('Episode summary and platform minimum extraction', () => {
  it('builds and emits compact episode summaries <= 400 chars', async () => {
    const emit = vi.fn().mockResolvedValue(null);
    const audit: HubAudit = { enabled: true, emit };
    const longReason = 'x'.repeat(500);

    const text = buildEpisodeSummaryText({
      userId: USER_ID,
      goalId: GOAL_ID,
      threadId: THREAD_ID,
      wakeKind: 'handle_execution_feedback',
      reason: longReason,
      platform: 'reddit',
      remainingGoalTotal: 85,
      currency: 'GBP',
      outcome: 'success',
    });
    expect(text.length).toBeLessThanOrEqual(EPISODE_SUMMARY_MAX_CHARS);

    await emitEpisodeSummaryAudit(audit, 'seedbed', {
      userId: USER_ID,
      goalId: GOAL_ID,
      threadId: THREAD_ID,
      wakeKind: 'autonomous_signal',
      reason: 'spend_milestone_25',
      remainingGoalTotal: 75,
      currency: 'USD',
      outcome: 'success',
    });
    expect(emit).toHaveBeenCalledTimes(1);
    const draft = emit.mock.calls[0]?.[0];
    expect(draft.action).toBe('brain.decision_made');
    expect(draft.tags).toContain('episode_summary');
    expect(String(draft.details.summary).length).toBeLessThanOrEqual(400);
  });

  it('extracts numeric platform minimums from refusal messages and details', () => {
    expect(extractPlatformMinimum('Reddit requires minimum daily budget of $5.00')).toEqual({
      minDailyBudget: 5,
      currency: 'USD',
    });
    expect(extractPlatformMinimum('Budget floor of £10')).toEqual({
      minDailyBudget: 10,
      currency: 'GBP',
    });
    expect(extractPlatformMinimum('refused', { minDailyBudget: 7.5, currency: 'eur' })).toEqual({
      minDailyBudget: 7.5,
      currency: 'EUR',
    });
    expect(extractPlatformMinimum('generic error without numbers')).toBeNull();
  });
});
