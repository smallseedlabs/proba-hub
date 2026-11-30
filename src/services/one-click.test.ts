import { describe, expect, it } from 'vitest';
import { activationCapRefusal, checkBindingAgainstPlan, createArgsMatchGrant, parseOneClickBinding, parseOneClickPlanBinding, checkPlanBinding, cellGrants, planLaunchProps, type OneClickBinding } from './one-click.js';

const grant: OneClickBinding = { dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', landingPageUrl: 'https://example.com/p', platform: 'meta', activate: true };
const plan = { platform: 'meta' as const, successMetric: 'clicks' as const, dailyBudget: 5, reasons: {} };

describe('one-click binding invariants', () => {
  it('parses only a complete binding', () => {
    expect(parseOneClickBinding(grant)).toEqual(grant);
    expect(parseOneClickBinding({ ...grant, activate: undefined })).toBeNull();
    expect(parseOneClickBinding({ ...grant, dailyBudget: -1 })).toBeNull();
    expect(parseOneClickBinding({ ...grant, platform: 'tiktok' })).toBeNull();
  });

  it('the click must equal the plan card: daily, platform, operator URL, currency, lifetime = daily x 7', () => {
    const ctx = { plan, operatorUrl: 'https://example.com/p', goalCurrency: 'GBP' };
    expect(checkBindingAgainstPlan(grant, ctx)).toEqual({ ok: true });
    expect(checkBindingAgainstPlan({ ...grant, dailyBudget: 6 }, ctx)).toMatchObject({ ok: false });
    expect(checkBindingAgainstPlan({ ...grant, platform: 'reddit' }, ctx)).toMatchObject({ ok: false });
    expect(checkBindingAgainstPlan({ ...grant, landingPageUrl: 'https://evil.example/p' }, ctx)).toMatchObject({ ok: false });
    expect(checkBindingAgainstPlan({ ...grant, currency: 'USD' }, ctx)).toMatchObject({ ok: false });
    expect(checkBindingAgainstPlan({ ...grant, lifetimeBudget: 70 }, ctx)).toMatchObject({ ok: false });
    expect(checkBindingAgainstPlan(grant, { ...ctx, plan: { ...plan, dailyBudget: undefined } })).toMatchObject({ ok: false });
  });

  it('a grant approves only the create that matches it, never more spend', () => {
    const args = { dailyBudget: 5, platform: 'meta', landingPageUrl: 'https://example.com/p', currency: 'gbp' };
    expect(createArgsMatchGrant('ads.create_campaign', args, grant)).toEqual({ ok: true });
    expect(createArgsMatchGrant('ads.update_campaign', args, grant)).toMatchObject({ ok: false });
    expect(createArgsMatchGrant('ads.create_campaign', { ...args, dailyBudget: 5.01 }, grant)).toMatchObject({ ok: false });
    expect(createArgsMatchGrant('ads.create_campaign', { ...args, lifetimeBudget: 36 }, grant)).toMatchObject({ ok: false, reason: 'lifetime_budget_over_grant' });
    expect(createArgsMatchGrant('ads.create_campaign', { ...args, landingPageUrl: 'https://example.com/other' }, grant)).toMatchObject({ ok: false });
  });

  it('activation cap guard: refuses over the grant, over the approved daily, or with the lifetime cap spent', () => {
    const campaign = { platform: 'meta', providerCampaignId: 'c1', currentDailyBudget: 5, currency: 'GBP' };
    expect(activationCapRefusal({ campaign, grant, approvedDaily: 5, totalCap: 35, spent: 0 })).toBeNull();
    expect(activationCapRefusal({ campaign: { ...campaign, currentDailyBudget: 6 }, grant })).toBe('daily_budget_over_grant');
    expect(activationCapRefusal({ campaign: { ...campaign, currentDailyBudget: 6 }, approvedDaily: 5 })).toBe('daily_budget_over_approved');
    expect(activationCapRefusal({ campaign, totalCap: 35, spent: 35 })).toBe('lifetime_cap_reached');
    expect(activationCapRefusal({ campaign: { ...campaign, providerCampaignId: null } })).toBe('campaign_not_on_platform');
    expect(activationCapRefusal({ campaign: { ...campaign, currentDailyBudget: null } })).toBe('daily_budget_unknown');
    expect(activationCapRefusal({ campaign: { ...campaign, platform: 'reddit' }, grant })).toBe('platform_not_granted');
  });
});

describe('plan card launch props (what one click stands for)', () => {
  const now = new Date('2026-11-28T12:00:00.000Z');
  it('binds the run length to the plan duration, else the Ads 7-day default, and says when the goal budget was capped', () => {
    const p = planLaunchProps({ plan: { platform: 'meta', successMetric: 'clicks', reasons: {}, dailyBudget: 5, durationDays: 3 }, goalBudget: { daily: 10, currency: 'gbp' }, landingPageUrl: 'https://x.test/r', now });
    expect(p).toMatchObject({ dailyBudget: 5, currency: 'GBP', goalDailyBudget: 10, cappedBelowGoal: true, runDays: 3, lifetimeBudget: 15, endDate: '2026-12-01T12:00:00.000Z' });
    const d = planLaunchProps({ plan: { platform: 'meta', successMetric: 'clicks', reasons: {}, dailyBudget: 5 }, goalBudget: { daily: 5, currency: 'GBP' }, landingPageUrl: 'https://x.test/r', now });
    expect(d).toMatchObject({ runDays: 7, lifetimeBudget: 35, cappedBelowGoal: false });
  });
  it('shows no launch props (so no one-click) without a planned daily budget or a goal currency', () => {
    expect(planLaunchProps({ plan: { platform: 'meta', successMetric: 'clicks', reasons: {} }, goalBudget: { daily: 5, currency: 'GBP' }, landingPageUrl: 'u', now })).toBeNull();
    expect(planLaunchProps({ plan: { platform: 'meta', successMetric: 'clicks', reasons: {}, dailyBudget: 5 }, goalBudget: null, landingPageUrl: 'u', now })).toBeNull();
  });
  it('a binding whose lifetime does not equal daily x the plan run length is refused', () => {
    const plan = { platform: 'meta' as const, successMetric: 'clicks' as const, dailyBudget: 5, durationDays: 3, reasons: {} };
    const b = { dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', landingPageUrl: 'https://x.test/r', platform: 'meta' as const, activate: true };
    expect(checkBindingAgainstPlan(b, { plan, operatorUrl: 'https://x.test/r', goalCurrency: 'GBP' })).toEqual({ ok: false, reason: 'lifetime_budget_mismatch' });
    expect(checkBindingAgainstPlan({ ...b, lifetimeBudget: 15 }, { plan, operatorUrl: 'https://x.test/r', goalCurrency: 'GBP' })).toEqual({ ok: true });
  });
});

describe('multi-platform one-click binding', () => {
  const plan2 = { platform: 'meta' as const, successMetric: 'clicks' as const, reasons: {}, dailyBudget: 10, cells: [{ platform: 'meta' as const, dailyBudget: 5 }, { platform: 'reddit' as const, dailyBudget: 5 }] };
  const b = { cells: [{ platform: 'meta', dailyBudget: 5, lifetimeBudget: 35 }, { platform: 'reddit', dailyBudget: 5, lifetimeBudget: 35 }], currency: 'GBP', landingPageUrl: 'https://x.test/r', activate: true };
  const ctx = { plan: plan2, operatorUrl: 'https://x.test/r', goalCurrency: 'GBP', goalDaily: 10 };
  it('accepts exactly the plan cells and yields one bound grant per cell', () => {
    const parsed = parseOneClickPlanBinding(b)!;
    expect(checkPlanBinding(parsed, ctx)).toEqual({ ok: true });
    expect(cellGrants(parsed)).toEqual([
      { platform: 'meta', dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', landingPageUrl: 'https://x.test/r', activate: true },
      { platform: 'reddit', dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', landingPageUrl: 'https://x.test/r', activate: true },
    ]);
  });
  it('refuses a missing, extra, changed or duplicated cell, and a total above the goal daily budget', () => {
    expect(checkPlanBinding(parseOneClickPlanBinding({ ...b, cells: [b.cells[0]] })!, ctx)).toEqual({ ok: false, reason: 'cells_mismatch' });
    expect(checkPlanBinding(parseOneClickPlanBinding({ ...b, cells: [b.cells[0], { ...b.cells[1], dailyBudget: 6, lifetimeBudget: 42 }] })!, ctx)).toEqual({ ok: false, reason: 'daily_budget_mismatch' });
    expect(parseOneClickPlanBinding({ ...b, cells: [b.cells[0], b.cells[0]] })).toBeNull();
    expect(checkPlanBinding(parseOneClickPlanBinding(b)!, { ...ctx, goalDaily: 8 })).toEqual({ ok: false, reason: 'total_daily_over_goal' });
  });
  it('allows compressed total-budget plans where dailyBudget > derived 7-day daily as long as lifetime <= goalTotal', () => {
    const planCompressed = { platform: 'meta' as const, successMetric: 'clicks' as const, reasons: {}, dailyBudget: 3.8, durationDays: 2 };
    const binding = parseOneClickPlanBinding({
      cells: [{ platform: 'meta', dailyBudget: 3.8, lifetimeBudget: 7.6 }],
      currency: 'GBP',
      landingPageUrl: 'https://x.test/r',
      activate: true,
    })!;
    expect(
      checkPlanBinding(binding, {
        plan: planCompressed,
        operatorUrl: 'https://x.test/r',
        goalCurrency: 'GBP',
        goalDaily: 1.42,
        goalTotal: 10,
      })
    ).toEqual({ ok: true });
  });
  it('the single-cell form still works and maps to one cell', () => {
    const one = parseOneClickPlanBinding({ dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', landingPageUrl: 'https://x.test/r', platform: 'meta', activate: true })!;
    expect(one.cells).toEqual([{ platform: 'meta', dailyBudget: 5, lifetimeBudget: 35 }]);
  });
  it('plan card launch props list every cell with its lifetime and the total', () => {
    const p = planLaunchProps({ plan: plan2, goalBudget: { daily: 10, currency: 'GBP' }, landingPageUrl: 'https://x.test/r', now: new Date('2026-11-28T12:00:00Z') })!;
    expect(p).toMatchObject({ dailyBudget: 10, lifetimeBudget: 70, cappedBelowGoal: false, cells: [{ platform: 'meta', dailyBudget: 5, lifetimeBudget: 35 }, { platform: 'reddit', dailyBudget: 5, lifetimeBudget: 35 }] });
  });
  it('sets lifetimeBudget to the sum of cell lifetimes rather than goalTotalBudget', () => {
    const planSplit = {
      platform: 'meta' as const,
      successMetric: 'clicks' as const,
      reasons: {},
      dailyBudget: 7.6,
      durationDays: 1,
      cells: [{ platform: 'meta' as const, dailyBudget: 3.8 }, { platform: 'reddit' as const, dailyBudget: 3.8 }],
    };
    const p = planLaunchProps({ plan: planSplit, goalBudget: { total: 10, daily: 10, currency: 'GBP' }, landingPageUrl: 'https://x.test/r', now: new Date('2026-11-28T12:00:00Z') })!;
    expect(p.lifetimeBudget).toBe(7.6);
    expect(p.goalTotalBudget).toBe(10);
    expect(p.cells).toEqual([
      { platform: 'meta', dailyBudget: 3.8, lifetimeBudget: 3.8 },
      { platform: 'reddit', dailyBudget: 3.8, lifetimeBudget: 3.8 },
    ]);
  });
});
