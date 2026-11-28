import { describe, expect, it } from 'vitest';
import { activationCapRefusal, checkBindingAgainstPlan, createArgsMatchGrant, parseOneClickBinding, type OneClickBinding } from './one-click.js';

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
