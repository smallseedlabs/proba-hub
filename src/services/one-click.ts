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
  /** 2 = a staged cell: held (deferred) until an approved expansion releases it. */
  stage?: 2;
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
  return { dailyBudget: daily, lifetimeBudget: lifetime, currency, landingPageUrl: url, platform, activate: r.activate, ...(r.stage === 2 ? { stage: 2 as const } : {}) };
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
  /** Total daily across cells. */
  dailyBudget: number;
  cells: Array<{ platform: 'reddit' | 'meta'; dailyBudget: number; lifetimeBudget: number; stage?: 2 }>;
  /** staged = later cells wait for the first stage's results (an approved expansion). */
  rollout: 'all_at_once' | 'staged';
  currency: string;
  goalDailyBudget?: number;
  goalTotalBudget?: number;
  cappedBelowGoal: boolean;
  runDays: number;
  lifetimeBudget: number;
  endDate: string;
  platform: 'reddit' | 'meta';
  landingPageUrl: string;
}

/** What the plan card must show so one click can stand for the launch: exact amounts, run length, end date. */
export function planLaunchProps(input: {
  plan?: DraftPlan;
  goalBudget?: { daily?: number; total?: number; currency?: string } | null;
  landingPageUrl: string;
  now: Date;
}): PlanLaunchProps | null {
  const { plan, goalBudget, landingPageUrl, now } = input;
  const cells = planCells(plan);
  if (!plan || cells.length === 0) return null;
  const currency = typeof goalBudget?.currency === 'string' && /^[A-Za-z]{3}$/.test(goalBudget.currency) ? goalBudget.currency.toUpperCase() : null;
  if (!currency) return null;
  const runDays = planRunDays(plan);
  const goalTotal = typeof goalBudget?.total === 'number' && goalBudget.total > 0 ? goalBudget.total : undefined;
  const goalDaily = typeof goalBudget?.daily === 'number' && goalBudget.daily > 0
    ? goalBudget.daily
    : goalTotal !== undefined
      ? money(Math.floor((goalTotal / runDays) * 100) / 100)
      : undefined;
  const dailyTotal = money(cells.reduce((s, c) => s + c.dailyBudget, 0));
  const lifetime = money(cells.reduce((s, c) => s + c.dailyBudget * runDays, 0));
  // Never issue a launch card whose cells would spend more than the operator's lifetime total.
  if (goalTotal !== undefined && lifetime > money(goalTotal) + 1e-9) return null;
  return {
    dailyBudget: dailyTotal,
    cells: cells.map((c) => ({ platform: c.platform, dailyBudget: c.dailyBudget, lifetimeBudget: money(c.dailyBudget * runDays), ...(c.stage === 2 ? { stage: 2 as const } : {}) })),
    rollout: cells.some((c) => c.stage === 2) ? 'staged' : 'all_at_once',
    currency,
    ...(goalDaily !== undefined ? { goalDailyBudget: goalDaily } : {}),
    ...(goalTotal !== undefined ? { goalTotalBudget: goalTotal } : {}),
    cappedBelowGoal: goalDaily !== undefined && dailyTotal < money(goalDaily),
    runDays,
    lifetimeBudget: lifetime,
    endDate: defaultEndDate(now, runDays),
    platform: cells[0]!.platform,
    landingPageUrl,
  };
}

/** End date the launch card shows: Ads' default run from now. */
export function defaultEndDate(now: Date, days = ADS_DEFAULT_RUN_DAYS): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

export interface PlanCell {
  platform: 'reddit' | 'meta';
  dailyBudget: number;
  stage?: 2;
}

/** The cells a plan launches: its explicit cells, else one cell on plan.platform at plan.dailyBudget. */
export function planCells(plan?: DraftPlan): PlanCell[] {
  if (!plan) return [];
  if (plan.cells && plan.cells.length > 0) return plan.cells.map((c) => ({ platform: c.platform, dailyBudget: c.dailyBudget, ...(c.stage === 2 ? { stage: 2 as const } : {}) }));
  return typeof plan.dailyBudget === 'number' && plan.dailyBudget > 0 ? [{ platform: plan.platform, dailyBudget: plan.dailyBudget }] : [];
}

/** What one click on a (possibly multi-platform) plan card stands for: every cell, each bound exactly. */
export interface OneClickPlanBinding {
  cells: Array<{ platform: 'reddit' | 'meta'; dailyBudget: number; lifetimeBudget: number; stage?: 2 }>;
  currency: string;
  landingPageUrl: string;
  activate: boolean;
}

/** Accepts the multi-cell form ({cells,...}) or the single-cell form ({platform,dailyBudget,lifetimeBudget,...}). */
export function parseOneClickPlanBinding(raw: unknown): OneClickPlanBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.cells)) {
    const single = parseOneClickBinding(raw);
    return single
      ? { cells: [{ platform: single.platform, dailyBudget: single.dailyBudget, lifetimeBudget: single.lifetimeBudget }], currency: single.currency, landingPageUrl: single.landingPageUrl, activate: single.activate }
      : null;
  }
  if (r.cells.length === 0 || r.cells.length > 4) return null;
  const cells: OneClickPlanBinding['cells'] = [];
  for (const c of r.cells) {
    const one = parseOneClickBinding({ ...(c as object), currency: r.currency, landingPageUrl: r.landingPageUrl, activate: r.activate });
    if (!one || cells.some((x) => x.platform === one.platform)) return null;
    cells.push({ platform: one.platform, dailyBudget: one.dailyBudget, lifetimeBudget: one.lifetimeBudget, ...(one.stage === 2 ? { stage: 2 as const } : {}) });
  }
  const head = parseOneClickBinding({ ...(r.cells[0] as object), currency: r.currency, landingPageUrl: r.landingPageUrl, activate: r.activate })!;
  return { cells, currency: head.currency, landingPageUrl: head.landingPageUrl, activate: head.activate };
}

/** Per-cell grants (one launch_grants row each) for a plan binding. */
export function cellGrants(b: OneClickPlanBinding): OneClickBinding[] {
  return b.cells.map((c) => ({ ...c, currency: b.currency, landingPageUrl: b.landingPageUrl, activate: b.activate }));
}

/**
 * The click must carry exactly the plan the card showed: the same set of cells (platform + daily),
 * each lifetime = daily x the plan run length, the operator URL and goal currency, and the total
 * daily no higher than the goal's daily budget.
 */
export function checkPlanBinding(
  binding: OneClickPlanBinding,
  input: { plan?: DraftPlan; operatorUrl?: string; goalCurrency?: string | null; goalDaily?: number | null; goalTotal?: number | null }
): Check {
  const cells = planCells(input.plan);
  if (cells.length === 0) return { ok: false, reason: 'plan_has_no_daily_budget' };
  if (cells.length !== binding.cells.length) return { ok: false, reason: 'cells_mismatch' };
  const days = planRunDays(input.plan);
  for (const c of cells) {
    const b = binding.cells.find((x) => x.platform === c.platform);
    if (!b) return { ok: false, reason: 'platform_mismatch' };
    if (money(b.dailyBudget) !== money(c.dailyBudget)) return { ok: false, reason: 'daily_budget_mismatch' };
    if (money(b.lifetimeBudget) !== money(c.dailyBudget * days)) return { ok: false, reason: 'lifetime_budget_mismatch' };
    if ((b.stage ?? 1) !== (c.stage ?? 1)) return { ok: false, reason: 'rollout_mismatch' };
  }
  if (!input.operatorUrl || canonicalUrl(binding.landingPageUrl) !== canonicalUrl(input.operatorUrl)) return { ok: false, reason: 'landing_url_mismatch' };
  if (input.goalCurrency && binding.currency !== input.goalCurrency.toUpperCase()) return { ok: false, reason: 'currency_mismatch' };
  const total = binding.cells.reduce((s, c) => s + c.dailyBudget, 0);
  const life = binding.cells.reduce((s, c) => s + c.lifetimeBudget, 0);
  const hasGoalTotal = typeof input.goalTotal === 'number' && input.goalTotal > 0;
  if (!hasGoalTotal && typeof input.goalDaily === 'number' && input.goalDaily > 0 && money(total) > money(input.goalDaily)) {
    return { ok: false, reason: 'total_daily_over_goal' };
  }
  if (hasGoalTotal && money(life) > money(input.goalTotal!)) return { ok: false, reason: 'total_lifetime_over_goal' };
  return { ok: true };
}
