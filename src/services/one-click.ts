import { parseLandingPageUrl } from '@smallseedlabs/proba-protocol';
import type { DraftPlan } from '../analytics/creative-draft.js';

/**
 * One-click launch: the operator's single spend-approval click on the plan card approves the plan,
 * the one ads.create_campaign that matches it, and the activation of the campaign it created —
 * bound to the exact amounts the card showed. Nothing here talks to a provider; these are the
 * checks the Hub runs before it acts on the operator's behalf.
 */

/** Ads applies this run length (and lifetime = daily × days) when the create carries no lifetime budget. */
export const ADS_DEFAULT_RUN_DAYS = 7;
/** A grant is only good for the launch that immediately follows the click. */
export const LAUNCH_GRANT_TTL_MS = 30 * 60 * 1000;
export const CREATE_CAMPAIGN_VERB = 'ads.create_campaign';

export interface OneClickBinding {
  dailyBudget: number;
  lifetimeBudget: number;
  currency: string;
  landingPageUrl: string;
  platform: 'reddit' | 'meta';
  activate: boolean;
}

export type Check = { ok: true } | { ok: false; reason: string };

const money = (n: number) => Math.round(n * 100) / 100;

export function canonicalUrl(value: string): string {
  const parsed = parseLandingPageUrl(value);
  const raw = parsed.ok ? parsed.url : value.trim();
  try {
    return new URL(raw).toString();
  } catch {
    return raw;
  }
}

/** The binding the web sent with the click, or null when it is not a complete one-click binding. */
export function parseOneClickBinding(raw: unknown): OneClickBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const daily = num(r.dailyBudget);
  const lifetime = num(r.lifetimeBudget);
  const currency = typeof r.currency === 'string' && /^[A-Za-z]{3}$/.test(r.currency) ? r.currency.toUpperCase() : null;
  const url = typeof r.landingPageUrl === 'string' && r.landingPageUrl.trim() ? r.landingPageUrl.trim() : null;
  const platform = r.platform === 'meta' || r.platform === 'reddit' ? r.platform : null;
  if (!daily || !lifetime || !currency || !url || !platform || typeof r.activate !== 'boolean') return null;
  return { dailyBudget: daily, lifetimeBudget: lifetime, currency, landingPageUrl: url, platform, activate: r.activate };
}

/** The click must carry exactly what the plan card showed: the approved plan, the operator URL, the goal currency. */
export function checkBindingAgainstPlan(
  binding: OneClickBinding,
  input: { plan?: DraftPlan; operatorUrl?: string; goalCurrency?: string | null }
): Check {
  const { plan, operatorUrl, goalCurrency } = input;
  if (!plan || typeof plan.dailyBudget !== 'number') return { ok: false, reason: 'plan_has_no_daily_budget' };
  if (money(binding.dailyBudget) !== money(plan.dailyBudget)) return { ok: false, reason: 'daily_budget_mismatch' };
  if (binding.platform !== plan.platform) return { ok: false, reason: 'platform_mismatch' };
  if (!operatorUrl || canonicalUrl(binding.landingPageUrl) !== canonicalUrl(operatorUrl)) return { ok: false, reason: 'landing_url_mismatch' };
  if (goalCurrency && binding.currency !== goalCurrency.toUpperCase()) return { ok: false, reason: 'currency_mismatch' };
  if (money(binding.lifetimeBudget) !== money(binding.dailyBudget * planRunDays(plan))) return { ok: false, reason: 'lifetime_budget_mismatch' };
  return { ok: true };
}

/** A create the grant may approve: the same daily budget, platform, URL and currency, and no more lifetime spend. */
export function createArgsMatchGrant(tool: string, args: Record<string, unknown>, grant: OneClickBinding): Check {
  if (tool !== CREATE_CAMPAIGN_VERB) return { ok: false, reason: 'not_a_create' };
  const daily = typeof args.dailyBudget === 'number' ? args.dailyBudget : NaN;
  if (money(daily) !== money(grant.dailyBudget)) return { ok: false, reason: 'daily_budget_mismatch' };
  if (args.platform !== grant.platform) return { ok: false, reason: 'platform_mismatch' };
  if (typeof args.landingPageUrl !== 'string' || canonicalUrl(args.landingPageUrl) !== canonicalUrl(grant.landingPageUrl)) {
    return { ok: false, reason: 'landing_url_mismatch' };
  }
  if (typeof args.currency !== 'string' || args.currency.toUpperCase() !== grant.currency) return { ok: false, reason: 'currency_mismatch' };
  const lifetime = typeof args.lifetimeBudget === 'number' ? args.lifetimeBudget : daily * ADS_DEFAULT_RUN_DAYS;
  if (money(lifetime) > money(grant.lifetimeBudget)) return { ok: false, reason: 'lifetime_budget_over_grant' };
  return { ok: true };
}

export interface ActivationCampaign {
  platform: string;
  providerCampaignId: string | null;
  currentDailyBudget: number | null;
  currency: string | null;
}

/**
 * Server-side cap guard for every activation (one-click or the Activate button): the campaign must
 * spend no more per day than the operator approved, and the goal's lifetime cap must not be spent.
 */
export function activationCapRefusal(input: {
  campaign: ActivationCampaign;
  approvedDaily?: number | null;
  totalCap?: number | null;
  spent?: number | null;
  grant?: OneClickBinding;
}): string | null {
  const { campaign, approvedDaily, totalCap, spent, grant } = input;
  if (!campaign.providerCampaignId) return 'campaign_not_on_platform';
  if (typeof campaign.currentDailyBudget !== 'number' || !(campaign.currentDailyBudget > 0)) return 'daily_budget_unknown';
  if (grant) {
    if (campaign.platform !== grant.platform) return 'platform_not_granted';
    if (money(campaign.currentDailyBudget) > money(grant.dailyBudget)) return 'daily_budget_over_grant';
    if (campaign.currency && campaign.currency.toUpperCase() !== grant.currency) return 'currency_not_granted';
  }
  if (typeof approvedDaily === 'number' && approvedDaily > 0 && money(campaign.currentDailyBudget) > money(approvedDaily)) {
    return 'daily_budget_over_approved';
  }
  if (typeof totalCap === 'number' && totalCap > 0 && typeof spent === 'number' && spent >= totalCap) return 'lifetime_cap_reached';
  return null;
}

/** Run length the plan card shows and the grant binds: the plan's duration, else Ads' default. */
export function planRunDays(plan?: { durationDays?: number }): number {
  const d = plan?.durationDays;
  return typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 90 ? d : ADS_DEFAULT_RUN_DAYS;
}

export interface PlanLaunchProps {
  dailyBudget: number;
  currency: string;
  goalDailyBudget?: number;
  cappedBelowGoal: boolean;
  runDays: number;
  lifetimeBudget: number;
  endDate: string;
  platform: 'reddit' | 'meta';
  landingPageUrl: string;
}

/** What the plan card must show so one click can stand for the launch: exact amounts, run length, end date. */
export function planLaunchProps(input: {
  plan?: { dailyBudget?: number; durationDays?: number; platform: 'reddit' | 'meta' };
  goalBudget?: { daily?: number; currency?: string } | null;
  landingPageUrl: string;
  now: Date;
}): PlanLaunchProps | null {
  const { plan, goalBudget, landingPageUrl, now } = input;
  if (!plan || typeof plan.dailyBudget !== 'number' || !(plan.dailyBudget > 0)) return null;
  const currency = typeof goalBudget?.currency === 'string' && /^[A-Za-z]{3}$/.test(goalBudget.currency) ? goalBudget.currency.toUpperCase() : null;
  if (!currency) return null;
  const runDays = planRunDays(plan);
  const goalDaily = typeof goalBudget?.daily === 'number' && goalBudget.daily > 0 ? goalBudget.daily : undefined;
  return {
    dailyBudget: plan.dailyBudget,
    currency,
    ...(goalDaily !== undefined ? { goalDailyBudget: goalDaily } : {}),
    cappedBelowGoal: goalDaily !== undefined && money(plan.dailyBudget) < money(goalDaily),
    runDays,
    lifetimeBudget: money(plan.dailyBudget * runDays),
    endDate: defaultEndDate(now, runDays),
    platform: plan.platform,
    landingPageUrl,
  };
}

/** End date the launch card shows: Ads' default run from now. */
export function defaultEndDate(now: Date, days = ADS_DEFAULT_RUN_DAYS): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}
