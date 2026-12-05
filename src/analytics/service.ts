/**
 * Analytics and action bot, Hub side.
 *
 * - Owner registers a Proba campaign for review (scoped to one provider/account).
 * - Scheduled and manual reviews are coalesced per workspace+user+campaign per
 *   cadence window (unique row + stable gateway idempotency key).
 * - The gateway evaluator returns a report or a dry-run proposal. Proposals are
 *   stored as `pending` for the owner; they are never executed automatically.
 * - Only an explicit owner `approve` (while execution is running, before the
 *   review window ends) sends the exact proposal to the gateway, which executes
 *   it through the Ads domain. Every step is audited.
 *
 * There is no delegated/automatic execution path here and no spend grant.
 * Moving budget between providers is not a proposal type.
 */

import { randomUUID } from 'node:crypto';
import { DEFAULT_REBALANCE, cellScore, hasMinData, planRebalance, type GoalMetric, type RebalanceCell, type RebalanceConfig, type RebalanceMove } from './rebalance.js';
import { ADS_DEFAULT_RUN_DAYS, LAUNCH_GRANT_TTL_MS, parseOneClickBinding } from '../services/one-click.js';
import type { PoolClient } from 'pg';
import { pool, transaction } from '../db/client.js';
import type { HubAudit } from '../audit/service.js';
import type { AssertionMinter } from '../auth/assertions/mint.js';
import type { GatewayTokenMinter } from '../auth/gateway-token.js';
import type { GatewayClient, GatewayRunRequest, GatewayRunSnapshot } from '../brain/gateway-client.js';
import { GatewayClientError } from '../brain/gateway-client.js';
import { getExecutionState, lockExecutionState } from '../services/execution-state.js';
import { logger } from '../logger.js';
import {
  decideIntent,
  rulesIssue,
  stableUuid,
  totals,
  windowKey,
  type AnalyticsRules,
  type MetricRow,
  type MetricTotals,
  type ReviewIntent,
} from './rules.js';
import {
  clampNextCheck,
  dueCheckpoint,
  reviewNoteOf,
  wakeTime,
  type ReviewBounds,
  type WakeEvent,
} from './reviewer.js';
import { REVIEW_LOCKS } from './reviewer.js';
import { activationCapRefusal, type OneClickBinding } from '../services/one-click.js';
import type { CampaignDeliveryResolver, CampaignDeliveryStatus } from './delivery.js';

export const AD_PLATFORMS = ['reddit', 'microsoft', 'google', 'meta'] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];

export class AnalyticsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400
  ) {
    super(message);
    this.name = 'AnalyticsError';
  }
}

export interface AnalyticsCampaign {
  workspaceId?: string | null;
  probaCampaignId: string;
  campaignName: string | null;
  goalId: string;
  threadId: string;
  platform: AdPlatform;
  accountId: string | null;
  providerCampaignId: string | null;
  currentDailyBudget: number | null;
  currency: string | null;
  reviewEnabled: boolean;
  rules: AnalyticsRules;
  /** When the brain reviewer wants to look again, and why (null before the first review). */
  nextCheckAt: string | null;
  nextCheckReason: string | null;
  lastReviewedAt: string | null;
  checkpointsDone: string[];
  wakeEvent: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoalStatus {
  goal: { id: string; title: string; status: string };
  plan: Record<string, unknown> | null;
  now: {
    state: 'no_campaign' | 'awaiting_approval' | 'running';
    campaigns: Array<{
      probaCampaignId: string;
      campaignName?: string | null;
      platform: string;
      accountId: string | null;
      providerCampaignId: string | null;
      currentDailyBudget: number | null;
      currency: string | null;
      reviewEnabled: boolean;
      lastReviewedAt: string | null;
      delivery: CampaignDeliveryStatus | null;
    }>;
    pendingProposals: number;
  };
  next: { checkAt: string; reason: string | null; probaCampaignId: string } | null;
  spend: { spent: number | null; dailyCap: number | null; totalCap: number | null; currency: string | null };
  progress: { metric: string | null; target: number | null; actual: number | null; checkpointsDone: string[] };
  decisions: Array<Record<string, unknown>>;
}

export interface AnalyticsReview {
  id: string;
  probaCampaignId: string;
  windowKey: string;
  intent: ReviewIntent | 'brain';
  trigger: 'schedule' | 'manual' | 'event';
  status: string;
  outcome: string | null;
  decisionId: string | null;
  summary: Record<string, unknown> | null;
  errorCode: string | null;
  coalesced?: boolean;
  createdAt: string;
}

export interface AnalyticsProposal {
  id: string;
  reviewId: string;
  probaCampaignId: string;
  platform: string;
  accountId: string | null;
  decisionId: string;
  verb: string;
  args: Record<string, unknown>;
  argsHash: string;
  reason: string | null;
  metrics: unknown;
  reviewWindowUntil: string;
  status: string;
  decidedAt: string | null;
  outcome: Record<string, unknown> | null;
  createdAt: string;
}

export interface AnalyticsServiceOptions {
  client: GatewayClient;
  serviceTokens: GatewayTokenMinter;
  assertions: AssertionMinter | null;
  workspaceId: string;
  tokenTtlSeconds: number;
  cadenceMs: number;
  /** Scheduled reviews: brain or the deterministic owner-rule evaluator (default here; config defaults to brain). */
  reviewer?: 'brain' | 'rules';
  /** Brain reviewer outer bounds (already narrowed to the gateway locks by config). */
  reviewBounds?: ReviewBounds;
  /** Optional resolver for live provider delivery & moderation status per campaign. */
  delivery?: CampaignDeliveryResolver | null;
  /** Optional callback to notify the user thread when rebalanceGoal executes or proposes changes. */
  onRebalanceCompleted?: (info: { userId: string; threadId: string; goalId: string; summary: string }) => Promise<void>;
  audit: HubAudit;
  now?: () => Date;
  /**
   * Staged rollout: ask the brain (on the goal thread) to create the next-stage cell. The create it
   * proposes is approved like any create: by a released one-click cell grant, or by the owner's card.
   */
  expand?: (input: { userId: string; threadId: string; goalId: string; platform: string; dailyBudget: number; reason: string }) => Promise<void>;
  rebalance?: Partial<RebalanceConfig>;
}

const ACTION_VERBS = new Set(['ads.pause_campaign', 'ads.update_campaign']);

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function campaignRow(row: Record<string, unknown>): AnalyticsCampaign {
  return {
    workspaceId: typeof row.workspace_id === 'string' && row.workspace_id.trim() ? row.workspace_id.trim() : null,
    probaCampaignId: String(row.proba_campaign_id),
    campaignName: typeof row.campaign_name === 'string' && row.campaign_name.trim() ? row.campaign_name.trim() : null,
    goalId: String(row.goal_id),
    threadId: String(row.thread_id),
    platform: row.platform as AdPlatform,
    accountId: (row.account_id as string | null) ?? null,
    providerCampaignId: (row.provider_campaign_id as string | null) ?? null,
    currentDailyBudget: num(row.current_daily_budget),
    currency: row.currency ? String(row.currency).trim() : null,
    reviewEnabled: Boolean(row.review_enabled),
    rules: (asRecord(row.rules) ?? {}) as AnalyticsRules,
    nextCheckAt: row.next_check_at ? iso(row.next_check_at) : null,
    nextCheckReason: (row.next_check_reason as string | null) ?? null,
    lastReviewedAt: row.last_reviewed_at ? iso(row.last_reviewed_at) : null,
    checkpointsDone: Array.isArray(row.checkpoints_done) ? (row.checkpoints_done as string[]) : [],
    wakeEvent: (row.wake_event as string | null) ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function reviewRow(row: Record<string, unknown>): AnalyticsReview {
  return {
    id: String(row.id),
    probaCampaignId: String(row.proba_campaign_id),
    windowKey: String(row.window_key),
    intent: row.intent as ReviewIntent,
    trigger: row.trigger as 'schedule' | 'manual',
    status: String(row.status),
    outcome: (row.outcome as string | null) ?? null,
    decisionId: (row.decision_id as string | null) ?? null,
    summary: asRecord(row.summary) ?? null,
    errorCode: (row.error_code as string | null) ?? null,
    createdAt: iso(row.created_at),
  };
}

function proposalRow(row: Record<string, unknown>): AnalyticsProposal {
  return {
    id: String(row.id),
    reviewId: String(row.review_id),
    probaCampaignId: String(row.proba_campaign_id),
    platform: String(row.platform),
    accountId: (row.account_id as string | null) ?? null,
    decisionId: String(row.decision_id),
    verb: String(row.verb),
    args: asRecord(row.args) ?? {},
    argsHash: String(row.args_hash),
    reason: (row.reason as string | null) ?? null,
    metrics: row.metrics ?? null,
    reviewWindowUntil: iso(row.review_window_until),
    status: String(row.status),
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    outcome: asRecord(row.outcome) ?? null,
    createdAt: iso(row.created_at),
  };
}

function metricRows(summary: Record<string, unknown> | null | undefined): MetricRow[] {
  const metrics = summary?.metrics;
  if (!Array.isArray(metrics)) return [];
  return metrics.map((m) => {
    const r = asRecord(m) ?? {};
    const v = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 'unknown') as number | 'unknown';
    return { impressions: v(r.impressions), clicks: v(r.clicks), spend: v(r.spend), conversions: v(r.conversions) };
  });
}

export function metricTotalsOf(summary: Record<string, unknown> | null | undefined): MetricTotals | undefined {
  const rows = metricRows(summary);
  return rows.length > 0 ? totals(rows) : undefined;
}

export class AnalyticsService {
  private readonly now: () => Date;

  constructor(private readonly options: AnalyticsServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  get workspaceId(): string {
    return this.options.workspaceId;
  }

  // ---------------------------------------------------------------- campaigns

  async registerCampaign(
    userId: string,
    input: {
      goalId: string;
      probaCampaignId: string;
      platform: string;
      accountId?: string;
      providerCampaignId?: string;
      currentDailyBudget?: number;
      currency?: string;
      rules?: unknown;
    }
  ): Promise<AnalyticsCampaign> {
    if (!(AD_PLATFORMS as readonly string[]).includes(input.platform)) {
      throw new AnalyticsError('invalid_platform', 'platform must be reddit, microsoft, google or meta');
    }
    const issue = rulesIssue(input.rules);
    if (issue) throw new AnalyticsError('invalid_rules', issue);
    if (input.currentDailyBudget !== undefined && !(input.currentDailyBudget > 0)) {
      throw new AnalyticsError('invalid_budget', 'currentDailyBudget must be positive when set (unknown is omitted, not 0)');
    }
    const goal = await pool.query<{ id: string; thread_id: string }>(
      'SELECT id, thread_id FROM goals WHERE id = $1 AND user_id = $2',
      [input.goalId, userId]
    );
    const goalRow = goal.rows[0];
    if (!goalRow) throw new AnalyticsError('goal_not_found', 'goal not found', 404);
    const result = await transaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO analytics_campaigns
           (workspace_id, user_id, proba_campaign_id, goal_id, thread_id, platform, account_id,
            provider_campaign_id, current_daily_budget, currency, rules, review_enabled, next_check_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,TRUE,NOW() + interval '1 hour')
         ON CONFLICT (workspace_id, user_id, proba_campaign_id) DO NOTHING
         RETURNING *`,
        [
          this.workspaceId,
          userId,
          input.probaCampaignId,
          goalRow.id,
          goalRow.thread_id,
          input.platform,
          input.accountId ?? null,
          input.providerCampaignId ?? null,
          input.currentDailyBudget ?? null,
          input.currency?.toUpperCase() ?? null,
          JSON.stringify(input.rules ?? {}),
        ]
      );
      if (!inserted.rows[0]) throw new AnalyticsError('campaign_exists', 'campaign is already registered', 409);
      await this.options.audit.emit(
        {
          action: 'goal.updated',
          outcome: 'success',
          userId,
          workspaceId: this.workspaceId,
          goalId: goalRow.id,
          threadId: goalRow.thread_id,
          target: { type: 'campaign', id: input.probaCampaignId },
          details: {
            change: 'analytics_campaign_registered',
            platform: input.platform,
            ...(input.accountId ? { accountId: input.accountId } : {}),
            rules: Object.keys(asRecord(input.rules) ?? {}),
            automaticExecution: false,
          },
        },
        { tx: client }
      );
      return inserted.rows[0];
    });
    return campaignRow(result);
  }

  async updateCampaign(
    userId: string,
    probaCampaignId: string,
    patch: { reviewEnabled?: boolean; currentDailyBudget?: number | null; rules?: unknown }
  ): Promise<AnalyticsCampaign> {
    if (patch.rules !== undefined) {
      const issue = rulesIssue(patch.rules);
      if (issue) throw new AnalyticsError('invalid_rules', issue);
    }
    if (patch.currentDailyBudget !== undefined && patch.currentDailyBudget !== null && !(patch.currentDailyBudget > 0)) {
      throw new AnalyticsError('invalid_budget', 'currentDailyBudget must be positive or null (unknown)');
    }
    const row = await transaction(async (client) => {
      const updated = await client.query(
        `UPDATE analytics_campaigns SET
           review_enabled = CASE WHEN provider_campaign_id IS NOT NULL THEN TRUE ELSE COALESCE($4, review_enabled) END,
           current_daily_budget = CASE WHEN $5::boolean THEN $6::numeric ELSE current_daily_budget END,
           rules = COALESCE($7::jsonb, rules),
           updated_at = NOW()
         WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3
         RETURNING *`,
        [
          this.workspaceId,
          userId,
          probaCampaignId,
          patch.reviewEnabled ?? null,
          patch.currentDailyBudget !== undefined,
          patch.currentDailyBudget ?? null,
          patch.rules === undefined ? null : JSON.stringify(patch.rules),
        ]
      );
      if (!updated.rows[0]) throw new AnalyticsError('campaign_not_found', 'campaign not found', 404);
      await this.options.audit.emit(
        {
          action: 'goal.updated',
          outcome: 'success',
          userId,
          workspaceId: this.workspaceId,
          goalId: String(updated.rows[0].goal_id),
          target: { type: 'campaign', id: probaCampaignId },
          details: { change: 'analytics_campaign_updated', fields: Object.keys(patch), automaticExecution: false },
        },
        { tx: client }
      );
      return updated.rows[0];
    });
    return campaignRow(row);
  }

  async listCampaigns(userId: string): Promise<AnalyticsCampaign[]> {
    const result = await pool.query(
      `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 ORDER BY created_at DESC LIMIT 200`,
      [this.workspaceId, userId]
    );
    return result.rows.map(campaignRow);
  }

  private async getCampaign(userId: string, probaCampaignId: string): Promise<AnalyticsCampaign> {
    const result = await pool.query(
      `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3`,
      [this.workspaceId, userId, probaCampaignId]
    );
    const row = result.rows[0];
    if (!row) throw new AnalyticsError('campaign_not_found', 'campaign not found', 404);
    return campaignRow(row);
  }

  async listReviews(userId: string, probaCampaignId?: string): Promise<AnalyticsReview[]> {
    const result = await pool.query(
      `SELECT * FROM analytics_reviews WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2
         AND ($3::text IS NULL OR proba_campaign_id = $3)
       ORDER BY created_at DESC LIMIT 100`,
      [this.workspaceId, userId, probaCampaignId ?? null]
    );
    return result.rows.map(reviewRow);
  }

  async listProposals(userId: string, status?: string): Promise<AnalyticsProposal[]> {
    await this.expireStale(userId);
    const result = await pool.query(
      `SELECT * FROM analytics_proposals WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2
         AND ($3::text IS NULL OR status = $3)
       ORDER BY created_at DESC LIMIT 100`,
      [this.workspaceId, userId, status ?? null]
    );
    return result.rows.map(proposalRow);
  }

  private async expireStale(userId: string): Promise<void> {
    const expired = await pool.query<{ id: string; proba_campaign_id: string; goal_id: string }>(
      `UPDATE analytics_proposals SET status = 'expired', updated_at = NOW()
       WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND status = 'pending' AND review_window_until <= $3
       RETURNING id, proba_campaign_id, goal_id`,
      [this.workspaceId, userId, this.now()]
    );
    for (const row of expired.rows) {
      await this.options.audit.emit(
        {
          action: 'approval.expired',
          outcome: 'denied',
          userId,
          workspaceId: this.workspaceId,
          goalId: row.goal_id,
          target: { type: 'proposal', id: row.id },
          errorCode: 'proposal_expired',
          details: { probaCampaignId: row.proba_campaign_id, reason: 'review window passed' },
        },
        { bestEffort: true }
      );
    }
  }

  // ------------------------------------------------------------------ reviews

  async latestCompletedSummary(userId: string, probaCampaignId: string): Promise<Record<string, unknown> | undefined> {
    const result = await pool.query(
      `SELECT summary FROM analytics_reviews
       WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3 AND status = 'completed' AND summary IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [this.workspaceId, userId, probaCampaignId]
    );
    return asRecord(result.rows[0]?.summary);
  }

  /**
   * Request one evaluator review. Coalesced: the same campaign + window + intent
   * returns the existing review instead of starting another gateway run.
   */
  async runReview(
    userId: string,
    probaCampaignId: string,
    opts: { trigger: 'schedule' | 'manual'; intent?: ReviewIntent; dailyBudget?: number; lifetimeBudget?: number; rebalanceCeiling?: number }
  ): Promise<AnalyticsReview> {
    const campaign = await this.getCampaign(userId, probaCampaignId);
    if (opts.trigger === 'schedule' && !campaign.reviewEnabled) {
      throw new AnalyticsError('review_disabled', 'scheduled review is disabled for this campaign', 409);
    }
    const state = await getExecutionState(userId);
    if (state !== 'running') {
      throw new AnalyticsError('execution_paused', `execution is ${state}; reviews wait until resumed`, 409);
    }

    let intent: ReviewIntent = opts.intent ?? 'report';
    let dailyBudget = opts.dailyBudget;
    let reason = 'manual review';
    if (!opts.intent) {
      const decision = decideIntent({
        rules: campaign.rules,
        metrics: metricTotalsOf(await this.latestCompletedSummary(userId, probaCampaignId)),
        currentDailyBudget: campaign.currentDailyBudget,
      });
      intent = decision.intent;
      reason = decision.reason;
      if (decision.intent === 'propose_cap') dailyBudget = decision.dailyBudget;
    }
    if (intent === 'propose_cap') {
      if (campaign.currentDailyBudget === null) {
        throw new AnalyticsError('budget_unknown', 'a cap proposal needs the current daily budget; unknown is not zero');
      }
      if (dailyBudget === undefined || !(dailyBudget > 0) || dailyBudget >= campaign.currentDailyBudget) {
        throw new AnalyticsError('cap_not_decrease', 'a cap proposal must be a decrease from the current daily budget');
      }
    }
    if (intent === 'propose_raise') {
      if (campaign.currentDailyBudget === null || dailyBudget === undefined || !(dailyBudget > campaign.currentDailyBudget)) {
        throw new AnalyticsError('raise_not_increase', 'a raise proposal must increase a known daily budget');
      }
      if (!(typeof opts.rebalanceCeiling === 'number' && opts.rebalanceCeiling >= dailyBudget)) {
        throw new AnalyticsError('raise_over_ceiling', 'a raise must stay inside the goal headroom');
      }
    }

    const key = windowKey(this.now(), this.options.cadenceMs);
    const idempotencyKey = stableUuid(this.workspaceId, userId, probaCampaignId, key, intent, String(dailyBudget ?? ''));
    const inserted = await pool.query(
      `INSERT INTO analytics_reviews
         (workspace_id, user_id, proba_campaign_id, window_key, intent, trigger, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (workspace_id, user_id, proba_campaign_id, window_key, intent) DO NOTHING
       RETURNING *`,
      [this.workspaceId, userId, probaCampaignId, key, intent, opts.trigger, idempotencyKey]
    );
    if (!inserted.rows[0]) {
      const existing = await pool.query(
        `SELECT * FROM analytics_reviews WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3
           AND window_key = $4 AND intent = $5`,
        [this.workspaceId, userId, probaCampaignId, key, intent]
      );
      return { ...reviewRow(existing.rows[0]), coalesced: true };
    }
    const review = reviewRow(inserted.rows[0]);
    const deliveryStatus = this.options.delivery
      ? await this.options.delivery
          .resolve({
            workspaceId: campaign.workspaceId || this.workspaceId,
            userId,
            probaCampaignId: campaign.probaCampaignId,
            platform: campaign.platform,
            accountId: campaign.accountId,
            providerCampaignId: campaign.providerCampaignId,
          })
          .catch(() => null)
      : null;

    const request: GatewayRunRequest = {
      traceId: randomUUID(),
      workspaceId: campaign.workspaceId || this.workspaceId,
      userId,
      goalId: campaign.goalId,
      threadId: campaign.threadId,
      stepId: review.id,
      stepType: 'review_performance',
      idempotencyKey,
      command: {
        kind: 'command',
        clientMsgId: idempotencyKey,
        type: 'send_message',
        threadId: campaign.threadId,
        payload: {
          text: `analytics review (${opts.trigger})`,
          probaCampaignId,
          ...(campaign.campaignName ? { campaignName: campaign.campaignName } : {}),
          platform: campaign.platform,
          ...(campaign.accountId ? { accountId: campaign.accountId } : {}),
          ...(campaign.providerCampaignId ? { providerCampaignId: campaign.providerCampaignId } : {}),
          ...(deliveryStatus ? { deliveryStatus } : {}),
          reviewIntent: intent,
          ...(intent === 'propose_cap' || intent === 'propose_raise'
            ? {
                dailyBudget,
                ...(opts.lifetimeBudget !== undefined ? { lifetimeBudget: opts.lifetimeBudget } : {}),
                currentDailyBudget: campaign.currentDailyBudget,
                ...(campaign.currency ? { currency: campaign.currency } : {}),
                ...(intent === 'propose_raise' ? { rebalanceCeiling: opts.rebalanceCeiling } : {}),
              }
            : {}),
        },
        sentAt: this.now().toISOString(),
      },
    };

    await this.options.audit.emit(
      {
        action: 'analytics.queried',
        outcome: 'partial',
        userId,
        workspaceId: this.workspaceId,
        goalId: campaign.goalId,
        threadId: campaign.threadId,
        target: { type: 'campaign', id: probaCampaignId },
        details: { reviewId: review.id, trigger: opts.trigger, intent, reason, windowKey: key, grantsSpend: false },
      },
      { bestEffort: true }
    );

    let snapshot: GatewayRunSnapshot;
    try {
      snapshot = await this.callGateway(request, campaign);
    } catch (error) {
      const code = error instanceof GatewayClientError ? error.code : 'gateway_error';
      await pool.query(
        `UPDATE analytics_reviews SET status = 'failed', error_code = $2, updated_at = NOW() WHERE id = $1`,
        [review.id, code]
      );
      await this.options.audit.emit(
        {
          action: 'system.job_failed',
          outcome: 'failure',
          userId,
          workspaceId: this.workspaceId,
          goalId: campaign.goalId,
          target: { type: 'campaign', id: probaCampaignId },
          errorCode: code,
          details: { reviewId: review.id, job: 'analytics_review' },
        },
        { bestEffort: true }
      );
      return { ...review, status: 'failed', errorCode: code };
    }

    const summary = asRecord(snapshot.analytics) ?? null;
    const outcome = typeof summary?.outcome === 'string' ? summary.outcome : null;
    const decisionId = typeof summary?.decisionId === 'string' ? summary.decisionId : null;
    const status = snapshot.status === 'completed' ? 'completed' : snapshot.status === 'blocked' ? 'blocked' : 'failed';
    await pool.query(
      `UPDATE analytics_reviews SET status = $2, outcome = $3, decision_id = $4, summary = $5, run_id = $6,
         error_code = $7, updated_at = NOW() WHERE id = $1`,
      [review.id, status, outcome, decisionId, summary ? JSON.stringify(summary) : null, snapshot.runId, snapshot.error?.code ?? null]
    );
    await this.options.audit.emit(
      {
        action: 'brain.decision_made',
        outcome: status === 'completed' ? 'success' : 'denied',
        userId,
        workspaceId: this.workspaceId,
        goalId: campaign.goalId,
        threadId: campaign.threadId,
        target: { type: 'campaign', id: probaCampaignId },
        ...(snapshot.error?.code ? { errorCode: snapshot.error.code } : {}),
        details: { reviewId: review.id, runId: snapshot.runId, outcome, decisionId, grantsSpend: false },
      },
      { bestEffort: true }
    );

    const proposal = asRecord(summary?.proposal);
    if (status === 'completed' && outcome === 'dry_run_proposal' && proposal && decisionId) {
      await this.recordProposal(userId, campaign, review.id, decisionId, summary!, proposal, reason, opts.trigger);
    }
    return { ...review, status, outcome, decisionId, summary };
  }

  private async recordProposal(
    userId: string,
    campaign: AnalyticsCampaign,
    reviewId: string,
    decisionId: string,
    summary: Record<string, unknown>,
    proposal: Record<string, unknown>,
    reason: string,
    trigger: 'schedule' | 'manual' | 'brain'
  ): Promise<void> {
    const verb = typeof proposal.verb === 'string' ? proposal.verb : '';
    const args = asRecord(proposal.args);
    const argsHash = typeof proposal.argsHash === 'string' ? proposal.argsHash : '';
    const until = typeof summary.reviewWindowUntil === 'string' ? summary.reviewWindowUntil : undefined;
    if (!ACTION_VERBS.has(verb) || !args || !argsHash || !until) {
      logger.warn({ reviewId, verb }, 'analytics proposal ignored: not a pause/cap proposal with a review window');
      return;
    }
    if (args.probaCampaignId !== campaign.probaCampaignId) {
      logger.warn({ reviewId }, 'analytics proposal ignored: campaign scope mismatch');
      return;
    }
    // Scheduled proposals must still match the owner's rule on the fresh metrics.
    if (trigger === 'schedule') {
      const recheck = decideIntent({
        rules: campaign.rules,
        metrics: metricTotalsOf(summary),
        currentDailyBudget: campaign.currentDailyBudget,
      });
      const expected = verb === 'ads.pause_campaign' ? 'propose_pause' : 'propose_cap';
      if (recheck.intent !== expected) {
        logger.info({ reviewId }, 'analytics proposal dropped: owner rule no longer holds on fresh metrics');
        return;
      }
      reason = recheck.reason;
    }
    await transaction(async (client) => {
      await client.query(
        `UPDATE analytics_proposals SET status = 'superseded', updated_at = NOW()
         WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3 AND status = 'pending'`,
        [this.workspaceId, userId, campaign.probaCampaignId]
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO analytics_proposals
           (review_id, workspace_id, user_id, proba_campaign_id, goal_id, thread_id, platform, account_id,
            decision_id, verb, args, args_hash, reason, metrics, review_window_until)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING id`,
        [
          reviewId,
          this.workspaceId,
          userId,
          campaign.probaCampaignId,
          campaign.goalId,
          campaign.threadId,
          campaign.platform,
          campaign.accountId,
          decisionId,
          verb,
          JSON.stringify(args),
          argsHash,
          reason,
          JSON.stringify(summary.metrics ?? []),
          until,
        ]
      );
      await this.options.audit.emit(
        {
          action: 'approval.requested',
          outcome: 'partial',
          userId,
          workspaceId: this.workspaceId,
          goalId: campaign.goalId,
          threadId: campaign.threadId,
          target: { type: 'proposal', id: inserted.rows[0]!.id },
          details: {
            probaCampaignId: campaign.probaCampaignId,
            platform: campaign.platform,
            verb,
            argsHash,
            decisionId,
            reviewWindowUntil: until,
            grantsSpend: false,
            automaticExecution: false,
          },
        },
        { tx: client }
      );
    });
  }

  // ---------------------------------------------------------------- decisions

  async decide(userId: string, proposalId: string, decision: 'approve' | 'reject'): Promise<AnalyticsProposal> {
    const locked = await transaction(async (client) => {
      const result = await client.query(
        'SELECT * FROM analytics_proposals WHERE id = $1 AND workspace_id = $2 AND user_id = $3 FOR UPDATE',
        [proposalId, this.workspaceId, userId]
      );
      const row = result.rows[0];
      if (!row) throw new AnalyticsError('proposal_not_found', 'proposal not found', 404);
      const proposal = proposalRow(row);
      if (proposal.status !== 'pending') {
        throw new AnalyticsError('proposal_not_pending', `proposal is ${proposal.status}`, 409);
      }
      if (Date.parse(proposal.reviewWindowUntil) <= this.now().getTime()) {
        await client.query(`UPDATE analytics_proposals SET status = 'expired', updated_at = NOW() WHERE id = $1`, [proposalId]);
        await this.audit(client, userId, row, 'approval.expired', 'denied', { reason: 'review window passed' }, 'proposal_expired');
        return { expired: true as const };
      }
      if (decision === 'reject') {
        await client.query(
          `UPDATE analytics_proposals SET status = 'rejected', decided_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [proposalId]
        );
        await this.audit(client, userId, row, 'approval.rejected', 'denied', { verb: proposal.verb });
        return { rejected: true as const };
      }
      const state = await lockExecutionState(client, userId, 'share');
      if (state !== 'running') {
        throw new AnalyticsError('execution_paused', `execution is ${state}; approve after resuming`, 409);
      }
      const actionKey = randomUUID();
      await client.query(
        `UPDATE analytics_proposals SET status = 'approved', decided_at = NOW(), action_idempotency_key = $2,
           updated_at = NOW() WHERE id = $1`,
        [proposalId, actionKey]
      );
      await this.audit(client, userId, row, 'approval.granted', 'success', { verb: proposal.verb, argsHash: proposal.argsHash });
      return { approved: true as const, proposal, actionKey };
    });

    if ('expired' in locked) throw new AnalyticsError('proposal_expired', 'proposal review window has passed', 409);
    if ('rejected' in locked) return this.getProposal(userId, proposalId);

    const { proposal, actionKey } = locked;
    const campaign = await this.getCampaign(userId, proposal.probaCampaignId).catch(() => undefined);
    const goalInfo = await this.goalOf(proposalId);
    const request: GatewayRunRequest = {
      traceId: randomUUID(),
      workspaceId: campaign?.workspaceId || this.workspaceId,
      userId,
      goalId: goalInfo.goalId,
      threadId: goalInfo.threadId,
      stepId: proposalId,
      stepType: 'handle_approval',
      idempotencyKey: actionKey,
      command: {
        kind: 'command',
        clientMsgId: actionKey,
        type: 'send_message',
        payload: {
          text: 'approved analytics action',
          analyticsAction: {
            proposalId,
            decisionId: proposal.decisionId,
            verb: proposal.verb,
            args: proposal.args,
            argsHash: proposal.argsHash,
            probaCampaignId: proposal.probaCampaignId,
            platform: proposal.platform,
            ...(proposal.accountId ? { accountId: proposal.accountId } : {}),
          },
        },
        sentAt: this.now().toISOString(),
      },
      resume: { askId: proposalId, choice: 'approve' },
    };

    let snapshot: GatewayRunSnapshot | undefined;
    let failure: { code: string; message: string } | undefined;
    try {
      snapshot = await this.callGateway(request);
    } catch (error) {
      failure = {
        code: error instanceof GatewayClientError ? error.code : 'gateway_error',
        message: error instanceof Error ? error.message : 'gateway error',
      };
    }
    const outcome = asRecord(snapshot?.actionOutcome);
    const ok = snapshot?.status === 'completed' && outcome?.ok === true;
    const status = ok ? 'executed' : 'failed';
    const outcomeBody = {
      ...(outcome ?? {}),
      ...(snapshot ? { runStatus: snapshot.status, runId: snapshot.runId } : {}),
      ...(snapshot?.error ? { code: snapshot.error.code, message: snapshot.error.message } : {}),
      ...(failure ? failure : {}),
      grantsSpend: false,
    };
    await transaction(async (client) => {
      const updated = await client.query(
        `UPDATE analytics_proposals SET status = $2, action_run_id = $3, outcome = $4, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [proposalId, status, snapshot?.runId ?? null, JSON.stringify(outcomeBody)]
      );
      const row = updated.rows[0];
      if (ok && proposal.verb === 'ads.update_campaign' && typeof proposal.args.dailyBudget === 'number') {
        await client.query(
          `UPDATE analytics_campaigns SET current_daily_budget = $4, updated_at = NOW()
           WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3`,
          [this.workspaceId, userId, proposal.probaCampaignId, proposal.args.dailyBudget]
        );
      }
      const action = ok
        ? proposal.verb === 'ads.pause_campaign'
          ? 'campaign.paused'
          : 'campaign.budget_changed'
        : 'tool.failed';
      await this.audit(
        client,
        userId,
        row,
        action,
        ok ? 'success' : 'failure',
        { verb: proposal.verb, runId: snapshot?.runId, hubApproval: true },
        ok ? undefined : outcomeBody.code as string | undefined
      );
    });
    return this.getProposal(userId, proposalId);
  }

  private async goalOf(proposalId: string): Promise<{ goalId: string; threadId: string }> {
    const result = await pool.query<{ goal_id: string; thread_id: string }>(
      'SELECT goal_id, thread_id FROM analytics_proposals WHERE id = $1',
      [proposalId]
    );
    return { goalId: result.rows[0]!.goal_id, threadId: result.rows[0]!.thread_id };
  }

  async getProposal(userId: string, proposalId: string): Promise<AnalyticsProposal> {
    const result = await pool.query(
      'SELECT * FROM analytics_proposals WHERE id = $1 AND workspace_id = $2 AND user_id = $3',
      [proposalId, this.workspaceId, userId]
    );
    if (!result.rows[0]) throw new AnalyticsError('proposal_not_found', 'proposal not found', 404);
    return proposalRow(result.rows[0]);
  }

  // ---------------------------------------------------------------- schedule

  /** One scheduler pass across all users' enabled campaigns. Coalesced per window. */
  // ---------------------------------------------------------------- goal optimiser

  /**
   * Compare a goal's cells on the goal metric and act: cut/pause the weaker, raise the stronger with the
   * freed budget, pause a cell the platform rejected, expand a staged plan. Every move is an analytics
   * proposal (gateway evaluator + Ads ledger re-check). It is approved automatically only when the goal was
   * launched with one click and the move stays inside that grant's total; otherwise it waits for the owner.
   */
  async rebalanceGoal(
    userId: string,
    goalId: string,
    opts: { trigger: 'schedule' | 'manual' }
  ): Promise<{ mode: 'one_click' | 'approval'; ceiling: number | null; reason: string; moves: Array<RebalanceMove & { status: string; proposalId?: string }> }> {
    const goal = (
      await pool.query<{ thread_id: string; budget: { daily?: number; currency?: string } | null; approved_plan: Record<string, unknown> | null }>(
        `SELECT thread_id, budget, to_jsonb(g) -> 'approved_plan' AS approved_plan FROM goals g WHERE id = $1 AND user_id = $2`,
        [goalId, userId]
      )
    ).rows[0];
    if (!goal) throw new AnalyticsError('goal_not_found', 'goal not found', 404);
    const state = await getExecutionState(userId);
    if (state !== 'running') return { mode: 'approval', ceiling: null, reason: `execution is ${state}`, moves: [] };
    const plan = goal.approved_plan ?? {};
    const metric = (typeof plan.successMetric === 'string' ? plan.successMetric : 'clicks') as GoalMetric;
    const campaigns = (await this.listCampaigns(userId)).filter((c) => c.goalId === goalId);
    const grants = (
      await pool.query<{ id: string; status: string; binding: unknown }>(
        `SELECT id, status, binding FROM launch_grants WHERE goal_id = $1 AND user_id = $2 AND status IN ('used', 'deferred', 'pending', 'claimed', 'activating')`,
        [goalId, userId]
      )
    ).rows;
    const oneClick = grants.some((g) => g.status === 'used');
    const grantTotal = grants.reduce((s, g) => s + (parseOneClickBinding(g.binding)?.dailyBudget ?? 0), 0);
    const rawBudget = goal.budget as { daily?: number; total?: number; currency?: string } | null | undefined;
    const goalTotal = typeof rawBudget?.total === 'number' && rawBudget.total > 0 ? rawBudget.total : null;
    const goalDaily = goalTotal ?? (typeof rawBudget?.daily === 'number' && rawBudget.daily > 0 ? rawBudget.daily : null);

    const cells: RebalanceCell[] = [];
    for (const c of campaigns) {
      const delivery = this.options.delivery
        ? await this.options.delivery
            .resolve({ workspaceId: c.workspaceId || this.workspaceId, userId, probaCampaignId: c.probaCampaignId, platform: c.platform, accountId: c.accountId, providerCampaignId: c.providerCampaignId })
            .catch(() => null)
        : null;
      const summaryMetrics = metricTotalsOf(await this.latestCompletedSummary(userId, c.probaCampaignId));
      const nm = delivery?.nativeMetrics;
      const metrics = nm
        ? {
            impressions: typeof nm.impressions === 'number' ? nm.impressions : 0,
            clicks: typeof nm.clicks === 'number' ? nm.clicks : 0,
            spend: typeof nm.spend === 'number' ? nm.spend : 0,
            conversions: typeof nm.conversions === 'number' ? nm.conversions : 0,
          }
        : summaryMetrics;
      cells.push({
        probaCampaignId: c.probaCampaignId,
        platform: c.platform,
        state: delivery?.state === 'rejected' ? 'rejected' : delivery?.state === 'paused' ? 'paused' : 'live',
        dailyBudget: c.currentDailyBudget,
        metrics,
      });
    }
    const totalSpent = cells.reduce(
      (s, c) => s + (typeof c.metrics?.spend === 'number' && Number.isFinite(c.metrics.spend) ? c.metrics.spend : 0),
      0
    );
    const remainingTotal = goalTotal !== null ? Math.max(0, Math.round((goalTotal - totalSpent) * 100) / 100) : null;
    if (remainingTotal !== null && remainingTotal <= 0) {
      await this.pauseGoalCampaigns(userId, goalId, 'goal_lifetime_budget_exhausted').catch((error) =>
        logger.warn({ goalId, err: error instanceof Error ? error.message : error }, 'failed to auto-pause exhausted goal')
      );
      return { mode: oneClick ? 'one_click' : 'approval', ceiling: 0, reason: 'goal lifetime budget exhausted — active campaigns paused', moves: [] };
    }
    const ceilings = [goalDaily, remainingTotal, oneClick ? grantTotal : null].filter(
      (n): n is number => typeof n === 'number' && n > 0
    );
    if (ceilings.length === 0) return { mode: oneClick ? 'one_click' : 'approval', ceiling: null, reason: 'no goal daily cap; nothing moves without one', moves: [] };
    const ceiling = Math.min(...ceilings);
    const planCellsRaw = Array.isArray(plan.cells) ? (plan.cells as Array<Record<string, unknown>>) : [];
    const deferred = planCellsRaw
      .filter((c) => c.stage === 2 && typeof c.platform === 'string' && typeof c.dailyBudget === 'number')
      .filter((c) => !campaigns.some((k) => k.platform === c.platform))
      .map((c) => ({ platform: String(c.platform), dailyBudget: Number(c.dailyBudget) }));

    const cfg = { ...DEFAULT_REBALANCE, ...(this.options.rebalance ?? {}) };
    const planned = planRebalance({ cells, metric, ceiling, deferred, config: cfg });
    await this.recordOutcomeExamples(userId, goalId, goal.thread_id, plan, metric, cells, cfg);
    const budgets = new Map(cells.filter((c) => c.state === 'live').map((c) => [c.probaCampaignId, c.dailyBudget ?? 0]));
    const results: Array<RebalanceMove & { status: string; proposalId?: string }> = [];
    // Cuts and pauses first so a raise only ever uses budget already freed.
    const ordered = [...planned.moves].sort((a, b) => rank(a) - rank(b));
    let cutPending = false;
    for (const move of ordered) {
      try {
        if (move.kind === 'expand') {
          const marked = await pool.query(
            `INSERT INTO goal_expansions (goal_id, platform) VALUES ($1, $2) ON CONFLICT (goal_id, platform) DO NOTHING RETURNING goal_id`,
            [goalId, move.platform]
          );
          if (!marked.rowCount) {
            results.push({ ...move, status: 'already_requested' });
            continue;
          }
          if (oneClick) {
            await pool.query(
              `UPDATE launch_grants SET status = 'pending', expires_at = $3
               WHERE goal_id = $1 AND status = 'deferred' AND binding->>'platform' = $2`,
              [goalId, move.platform, new Date(this.now().getTime() + LAUNCH_GRANT_TTL_MS).toISOString()]
            );
          }
          await this.options.expand?.({ userId, threadId: goal.thread_id, goalId, platform: move.platform, dailyBudget: move.dailyBudget, reason: move.reason });
          results.push({ ...move, status: oneClick ? 'expanding_auto' : 'expanding_needs_approval' });
          continue;
        }
        const intent: ReviewIntent = move.kind === 'pause' ? 'propose_pause' : move.to < move.from ? 'propose_cap' : 'propose_raise';
        if (intent === 'propose_raise' && cutPending) {
          // The owner has not approved the cut yet: the raise is proposed on a later pass, so the total never
          // goes above the ceiling whatever they decide.
          results.push({ ...move, status: 'waits_for_cut' });
          continue;
        }
        let rebalanceCeiling: number | undefined;
        if (intent === 'propose_raise' && move.kind === 'set_budget') {
          const others = [...budgets.entries()].filter(([id]) => id !== move.probaCampaignId).reduce((s, [, v]) => s + v, 0);
          rebalanceCeiling = Math.round((ceiling - others) * 100) / 100;
        }
        let lifetimeBudget: number | undefined;
        if (move.kind === 'set_budget') {
          const totalDays = typeof plan.durationDays === 'number' && plan.durationDays > 0 ? plan.durationDays : ADS_DEFAULT_RUN_DAYS;
          const cell = cells.find((c) => c.probaCampaignId === move.probaCampaignId);
          const campaign = campaigns.find((c) => c.probaCampaignId === move.probaCampaignId);
          const alreadySpent = typeof cell?.metrics?.spend === 'number' && Number.isFinite(cell.metrics.spend) ? cell.metrics.spend : 0;
          const parsedCreated = campaign ? Date.parse(campaign.createdAt) : Number.NaN;
          const elapsedDays = Number.isFinite(parsedCreated) ? Math.max(0, (this.now().getTime() - parsedCreated) / 86_400_000) : 0;
          const remainingDays = Math.max(1, Math.ceil(totalDays - elapsedDays));
          const additionalLifetime = remainingTotal !== null ? Math.min(move.to * remainingDays, remainingTotal) : move.to * remainingDays;
          lifetimeBudget = Math.round((alreadySpent + additionalLifetime) * 100) / 100;
        }
        const review = await this.runReview(userId, move.probaCampaignId, {
          trigger: 'manual',
          intent,
          ...(move.kind === 'set_budget' ? { dailyBudget: move.to, lifetimeBudget } : {}),
          ...(rebalanceCeiling !== undefined ? { rebalanceCeiling } : {}),
        });
        const proposal = (
          await pool.query<{ id: string }>(`SELECT id FROM analytics_proposals WHERE review_id = $1 AND status = 'pending' LIMIT 1`, [review.id])
        ).rows[0];
        if (!proposal) {
          results.push({ ...move, status: `not_proposed:${review.errorCode ?? review.outcome ?? review.status}` });
          continue;
        }
        if (!oneClick) {
          if (intent !== 'propose_raise') cutPending = true;
          results.push({ ...move, status: 'awaiting_approval', proposalId: proposal.id });
          continue;
        }
        const done = await this.decide(userId, proposal.id, 'approve');
        if (done.status === 'executed') {
          if (move.kind === 'pause') budgets.delete(move.probaCampaignId);
          else budgets.set(move.probaCampaignId, move.to);
        }
        results.push({ ...move, status: done.status, proposalId: proposal.id });
        if (done.status !== 'executed' && intent !== 'propose_raise') break; // a failed cut frees nothing; stop before any raise
      } catch (error) {
        results.push({ ...move, status: `error:${error instanceof AnalyticsError ? error.code : 'failed'}` });
        if (move.kind !== 'set_budget' || move.to < move.from) break;
      }
    }
    await this.options.audit.emit(
      {
        action: 'brain.decision_made',
        outcome: 'success',
        userId,
        workspaceId: this.workspaceId,
        goalId,
        threadId: goal.thread_id,
        target: { type: 'goal', id: goalId },
        details: {
          job: 'goal_rebalance',
          trigger: opts.trigger,
          mode: oneClick ? 'one_click' : 'approval',
          metric,
          ceiling,
          reason: planned.reason,
          moves: results.map((m) => ({ kind: m.kind, platform: m.platform, status: m.status, ...(m.kind === 'set_budget' ? { from: m.from, to: m.to } : {}), ...(m.kind === 'expand' ? { dailyBudget: m.dailyBudget } : {}) })),
          grantsSpend: false,
        },
      },
      { bestEffort: true }
    );
    if (results.length > 0 && goal.thread_id && this.options.onRebalanceCompleted) {
      const moveSummary = results
        .map((m) =>
          m.kind === 'set_budget'
            ? `${m.platform}: ${m.from} -> ${m.to}/day (${m.status})`
            : m.kind === 'expand'
              ? `${m.platform}: expand ${m.dailyBudget}/day (${m.status})`
              : `${m.platform}: ${m.kind} (${m.status})`
        )
        .join('; ');
      const summary = `Rebalance update (${oneClick ? 'applied' : 'proposed'}): ${moveSummary}. Reason: ${planned.reason}`;
      await this.options.onRebalanceCompleted({ userId, threadId: goal.thread_id, goalId, summary }).catch((err) => {
        logger.warn({ err, goalId }, 'rebalance notification failed');
      });
    }
    return { mode: oneClick ? 'one_click' : 'approval', ceiling, reason: planned.reason, moves: results };
  }

  /**
   * Every real campaign outcome becomes an example the brain can retrieve later: one audit event per cell with enough
   * data (platform, plan choices, metrics, and a short postmortem against its sibling cells). proba-memory ingests
   * brain.decision_made events; nothing here is a rule, it is evidence for the next plan.
   */
  private async recordOutcomeExamples(
    userId: string,
    goalId: string,
    threadId: string,
    plan: Record<string, unknown>,
    metric: GoalMetric,
    cells: RebalanceCell[],
    cfg: RebalanceConfig
  ): Promise<void> {
    const scored = cells
      .filter((c) => hasMinData(c, cfg))
      .map((c) => ({ c, s: cellScore(metric, c.metrics) }))
      .filter((x): x is { c: RebalanceCell; s: number } => x.s !== null);
    const best = scored.length ? Math.max(...scored.map((x) => x.s)) : 0;
    for (const { c, s } of scored) {
      const m = c.metrics!;
      const n = (v: unknown) => (typeof v === 'number' ? v : null);
      const impressions = n(m.impressions);
      const clicks = n(m.clicks);
      const spend = n(m.spend);
      const ctr = impressions && clicks !== null ? Number((clicks / impressions).toFixed(4)) : null;
      const cpc = clicks && spend !== null ? Number((spend / clicks).toFixed(2)) : null;
      const rank = scored.length > 1 ? (s >= best ? 'best cell' : `${Math.round((s / (best || 1)) * 100)}% of the best cell`) : 'only cell';
      await this.options.audit.emit(
        {
          action: 'brain.decision_made',
          outcome: 'success',
          userId,
          workspaceId: this.workspaceId,
          goalId,
          threadId,
          target: { type: 'campaign', id: c.probaCampaignId },
          details: {
            job: 'campaign_outcome',
            example: true,
            platform: c.platform,
            state: c.state,
            successMetric: metric,
            rollout: Array.isArray(plan.cells) && (plan.cells as Array<Record<string, unknown>>).some((x) => x.stage === 2) ? 'staged' : 'all_at_once',
            cells: cells.length,
            dailyBudget: c.dailyBudget ?? 0,
            impressions: impressions ?? 0,
            clicks: clicks ?? 0,
            spend: spend ?? 0,
            ...(ctr !== null ? { ctr } : {}),
            ...(cpc !== null ? { cpc } : {}),
            ...(typeof plan.confidence === 'string' ? { planConfidence: plan.confidence } : {}),
            summary: `[${c.platform}] ${metric}: ${clicks ?? '?'} clicks / ${impressions ?? '?'} impressions for ${spend ?? '?'} spent (${rank}).`.slice(0, 200),
            grantsSpend: false,
          },
        },
        { bestEffort: true }
      );
    }
  }

  async scheduleTick(): Promise<{ attempted: number; coalesced: number; skipped: number }> {
    const brain = this.options.reviewer === 'brain';
    // Brain reviewer: only campaigns whose chosen check time has come (first look after the minimum interval).
    // Query across all workspaces (user workspaces are ws_<userId>, not necessarily this.workspaceId).
    const due = await pool.query<{ user_id: string; proba_campaign_id: string }>(
      brain
        ? `SELECT c.user_id, c.proba_campaign_id FROM analytics_campaigns c
           LEFT JOIN goals g ON g.id = c.goal_id AND g.user_id = c.user_id
           LEFT JOIN execution_state e ON e.user_id = c.user_id
           WHERE c.review_enabled = TRUE
             AND COALESCE(g.status, 'active') = 'active'
             AND COALESCE(e.state, 'running') = 'running'
             AND COALESCE(c.next_check_at, c.created_at + make_interval(secs => $1)) <= $2
           ORDER BY COALESCE(c.next_check_at, c.created_at) ASC LIMIT 500`
        : `SELECT c.user_id, c.proba_campaign_id FROM analytics_campaigns c
           LEFT JOIN goals g ON g.id = c.goal_id AND g.user_id = c.user_id
           LEFT JOIN execution_state e ON e.user_id = c.user_id
           WHERE c.review_enabled = TRUE
             AND COALESCE(g.status, 'active') = 'active'
             AND COALESCE(e.state, 'running') = 'running'
           ORDER BY c.updated_at ASC LIMIT 500`,
      brain ? [this.bounds.minCheckHours * 3600, this.now()] : []
    );
    let attempted = 0;
    let coalesced = 0;
    let skipped = 0;
    for (const row of due.rows) {
      try {
        const review = brain
          ? await this.runBrainReview(row.user_id, row.proba_campaign_id, { trigger: 'schedule' })
          : await this.runReview(row.user_id, row.proba_campaign_id, { trigger: 'schedule' });
        if (review.coalesced) coalesced += 1;
        else attempted += 1;
      } catch (error) {
        skipped += 1;
        logger.warn(
          { userId: row.user_id, probaCampaignId: row.proba_campaign_id, err: error instanceof Error ? error.message : error },
          'scheduled analytics review skipped'
        );
      }
    }
    // 5-minute deterministic Goal Spend Guard: runs for ALL active goals (decoupled from 6h-72h review cadence).
    const activeGoals = await pool.query<{ goal_id: string; user_id: string; workspace_id: string; budget: unknown }>(
      `SELECT DISTINCT c.goal_id::text AS goal_id, c.user_id, c.workspace_id, g.budget
       FROM analytics_campaigns c
       JOIN goals g ON g.id = c.goal_id AND g.user_id = c.user_id
       LEFT JOIN execution_state e ON e.user_id = c.user_id
       WHERE c.goal_id IS NOT NULL AND g.status = 'active'
         AND COALESCE(e.state, 'running') = 'running'`
    );
    for (const g of activeGoals.rows) {
      const rawBudget = g.budget as { total?: number } | null | undefined;
      const goalTotal = typeof rawBudget?.total === 'number' && rawBudget.total > 0 ? rawBudget.total : null;
      if (goalTotal === null) continue;
      const goalCampaigns = (await this.listCampaigns(g.user_id)).filter((c) => c.goalId === g.goal_id);
      let totalSpent = 0;
      for (const c of goalCampaigns) {
        const delivery = this.options.delivery
          ? await this.options.delivery
              .resolve({ workspaceId: g.workspace_id || this.workspaceId, userId: g.user_id, probaCampaignId: c.probaCampaignId, platform: c.platform, accountId: c.accountId, providerCampaignId: c.providerCampaignId })
              .catch(() => null)
          : null;
        const m = delivery?.nativeMetrics ?? metricTotalsOf(await this.latestCompletedSummary(g.user_id, c.probaCampaignId));
        if (typeof m?.spend === 'number' && Number.isFinite(m.spend)) totalSpent += m.spend;
      }
      if (totalSpent >= goalTotal) {
        await this.pauseGoalCampaigns(g.user_id, g.goal_id, 'goal_lifetime_budget_exhausted').catch((error) =>
          logger.warn({ goalId: g.goal_id, err: error instanceof Error ? error.message : error }, 'scheduled goal spend guard pause failed')
        );
      }
    }

    // After the metrics sync: optimise all active goals with more than one cell, or a staged plan, once per tick.
    const goals = new Map<string, string>();
    for (const g of activeGoals.rows) {
      goals.set(g.goal_id, g.user_id);
    }
    for (const [goalId, userId] of goals) {
      await this.rebalanceGoal(userId, goalId, { trigger: 'schedule' }).catch((error) =>
        logger.warn({ goalId, err: error instanceof Error ? error.message : error }, 'goal rebalance skipped')
      );
    }
    await this.options.audit.emit(
      {
        action: 'system.job_run',
        outcome: 'success',
        workspaceId: this.workspaceId,
        details: { job: 'analytics_review_schedule', reviewer: brain ? 'brain' : 'rules', attempted, coalesced, skipped },
      },
      { bestEffort: true }
    );
    return { attempted, coalesced, skipped };
  }

  // ---------------------------------------------------------------- brain reviewer

  private get bounds(): ReviewBounds {
    return this.options.reviewBounds ?? { ...REVIEW_LOCKS };
  }

  /** The approved plan saved by the plan card (goals.approved_plan, proba-hub#51); null when absent. */
  private async approvedPlan(goalId: string): Promise<Record<string, unknown> | null> {
    // to_jsonb keeps this safe on a schema without the column (plan card not migrated yet).
    const result = await pool.query(`SELECT to_jsonb(g) -> 'approved_plan' AS plan FROM goals g WHERE g.id = $1`, [goalId]);
    return asRecord(result.rows[0]?.plan) ?? null;
  }

  /**
   * Start one system-initiated brain review (a normal gateway run with reviewIntent=brain). The brain decides
   * whether to change anything and when to look again; Hub stores its note, clamps the next check to the
   * bounds, and turns any change into the usual pending proposal (owner approval; never auto-executed).
   */
  async runBrainReview(
    userId: string,
    probaCampaignId: string,
    opts: { trigger: 'schedule' | 'manual' | 'event'; wakeEvent?: WakeEvent }
  ): Promise<AnalyticsReview> {
    const campaign = await this.getCampaign(userId, probaCampaignId);
    if (opts.trigger !== 'manual' && !campaign.reviewEnabled) {
      throw new AnalyticsError('review_disabled', 'scheduled review is disabled for this campaign', 409);
    }
    const state = await getExecutionState(userId);
    if (state !== 'running') {
      throw new AnalyticsError('execution_paused', `execution is ${state}; reviews wait until resumed`, 409);
    }
    const now = this.now();
    const bounds = this.bounds;
    const plan = await this.approvedPlan(campaign.goalId);
    const durationDays = typeof plan?.durationDays === 'number' ? plan.durationDays : undefined;
    const checkpoint = dueCheckpoint(now, new Date(campaign.createdAt), campaign.checkpointsDone, durationDays);
    const wakeEvent = opts.wakeEvent ?? (campaign.wakeEvent as WakeEvent | null) ?? undefined;
    // Coalesce: one review per chosen check time (or per hour for manual / event wakes).
    const slot =
      opts.trigger === 'schedule' && !wakeEvent
        ? `s:${campaign.nextCheckAt ?? 'first'}`
        : `${opts.trigger}:${wakeEvent ?? ''}:${now.toISOString().slice(0, 13)}`;
    const key = `brain:${stableUuid(slot, checkpoint ?? '').slice(0, 36)}`.slice(0, 64);
    const idempotencyKey = stableUuid(this.workspaceId, userId, probaCampaignId, key, 'brain');
    const inserted = await pool.query(
      `INSERT INTO analytics_reviews
         (workspace_id, user_id, proba_campaign_id, window_key, intent, trigger, idempotency_key)
       VALUES ($1,$2,$3,$4,'brain',$5,$6)
       ON CONFLICT (workspace_id, user_id, proba_campaign_id, window_key, intent) DO NOTHING
       RETURNING *`,
      [this.workspaceId, userId, probaCampaignId, key, opts.trigger, idempotencyKey]
    );
    if (!inserted.rows[0]) {
      const existing = await pool.query(
        `SELECT * FROM analytics_reviews WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3
           AND window_key = $4 AND intent = 'brain'`,
        [this.workspaceId, userId, probaCampaignId, key]
      );
      return { ...reviewRow(existing.rows[0]), coalesced: true };
    }
    const review = reviewRow(inserted.rows[0]);
    const deliveryStatus = this.options.delivery
      ? await this.options.delivery
          .resolve({
            workspaceId: campaign.workspaceId || this.workspaceId,
            userId,
            probaCampaignId: campaign.probaCampaignId,
            platform: campaign.platform,
            accountId: campaign.accountId,
            providerCampaignId: campaign.providerCampaignId,
          })
          .catch(() => null)
      : null;

    // Fetch sibling experiment cells under the same goal so the Brain Reviewer can compare multi-cell performance head-to-head.
    const siblingRows = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND goal_id = $3 AND proba_campaign_id <> $4 ORDER BY created_at`,
        [this.workspaceId, userId, campaign.goalId, probaCampaignId]
      )
    ).rows.map(campaignRow);
    const peerCampaigns = await Promise.all(
      siblingRows.map(async (sib) => {
        const sibDelivery = this.options.delivery
          ? await this.options.delivery
              .resolve({
                workspaceId: sib.workspaceId || this.workspaceId,
                userId,
                probaCampaignId: sib.probaCampaignId,
                platform: sib.platform,
                accountId: sib.accountId,
                providerCampaignId: sib.providerCampaignId,
              })
              .catch(() => null)
          : null;
        return {
          probaCampaignId: sib.probaCampaignId,
          ...(sib.campaignName ? { campaignName: sib.campaignName } : {}),
          platform: sib.platform,
          currentDailyBudget: sib.currentDailyBudget,
          currency: sib.currency,
          deliveryState: sibDelivery?.state ?? null,
          deliveryLabel: sibDelivery?.label ?? null,
          nativeMetrics: sibDelivery?.nativeMetrics ?? null,
        };
      })
    );

    const request: GatewayRunRequest = {
      traceId: randomUUID(),
      workspaceId: campaign.workspaceId || this.workspaceId,
      userId,
      goalId: campaign.goalId,
      threadId: campaign.threadId,
      stepId: review.id,
      stepType: 'review_performance',
      idempotencyKey,
      command: {
        kind: 'command',
        clientMsgId: idempotencyKey,
        type: 'send_message',
        threadId: campaign.threadId,
        payload: {
          text: `campaign review (${opts.trigger}${wakeEvent ? `: ${wakeEvent}` : ''})`,
          probaCampaignId,
          ...(campaign.campaignName ? { campaignName: campaign.campaignName } : {}),
          platform: campaign.platform,
          ...(campaign.accountId ? { accountId: campaign.accountId } : {}),
          ...(campaign.providerCampaignId ? { providerCampaignId: campaign.providerCampaignId } : {}),
          ...(deliveryStatus ? { deliveryStatus } : {}),
          ...(peerCampaigns.length > 0 ? { peerCampaigns } : {}),
          reviewIntent: 'brain',
          reviewTrigger: opts.trigger,
          ...(wakeEvent ? { wakeEvent } : {}),
          ...(checkpoint ? { checkpoint } : {}),
          ...(plan ? { plan } : {}),
          ...(campaign.currentDailyBudget !== null ? { currentDailyBudget: campaign.currentDailyBudget } : {}),
          ...(campaign.currency ? { currency: campaign.currency } : {}),
          ...(campaign.lastReviewedAt ? { lastReviewedAt: campaign.lastReviewedAt } : {}),
          launchedAt: campaign.createdAt,
          reviewBounds: bounds,
        },
        sentAt: now.toISOString(),
      },
    };

    await this.options.audit.emit(
      {
        action: 'analytics.queried',
        outcome: 'partial',
        userId,
        workspaceId: this.workspaceId,
        goalId: campaign.goalId,
        threadId: campaign.threadId,
        target: { type: 'campaign', id: probaCampaignId },
        details: { reviewId: review.id, reviewer: 'brain', trigger: opts.trigger, wakeEvent, checkpoint, grantsSpend: false },
      },
      { bestEffort: true }
    );

    let snapshot: GatewayRunSnapshot;
    try {
      snapshot = await this.callGateway(request, campaign);
    } catch (error) {
      const code = error instanceof GatewayClientError ? error.code : 'gateway_error';
      await pool.query(`UPDATE analytics_reviews SET status = 'failed', error_code = $2, updated_at = NOW() WHERE id = $1`, [review.id, code]);
      // Try again after the minimum interval rather than every tick.
      await this.scheduleNext(userId, probaCampaignId, new Date(now.getTime() + bounds.minCheckHours * 3_600_000), `review failed (${code}); retrying`, null);
      await this.options.audit.emit(
        {
          action: 'system.job_failed',
          outcome: 'failure',
          userId,
          workspaceId: this.workspaceId,
          goalId: campaign.goalId,
          target: { type: 'campaign', id: probaCampaignId },
          errorCode: code,
          details: { reviewId: review.id, job: 'campaign_review' },
        },
        { bestEffort: true }
      );
      return { ...review, status: 'failed', errorCode: code };
    }

    const summary = asRecord(snapshot.analytics) ?? null;
    const outcome = typeof summary?.outcome === 'string' ? summary.outcome : null;
    const decisionId = typeof summary?.decisionId === 'string' ? summary.decisionId : null;
    const status = snapshot.status === 'completed' ? 'completed' : snapshot.status === 'blocked' ? 'blocked' : 'failed';
    const note = reviewNoteOf(summary);
    const next = status === 'completed' ? clampNextCheck(now, bounds, note?.nextCheckAt) : { at: new Date(now.getTime() + bounds.minCheckHours * 3_600_000), clamped: true };
    const nextReason =
      status !== 'completed'
        ? `review ${status}${snapshot.error?.code ? ` (${snapshot.error.code})` : ''}; retrying`
        : note?.nextCheckReason ?? 'no note from the review; default check';
    const stored = summary
      ? {
          ...summary,
          // A pending change lives until the next check the brain chose (clamped).
          ...(note ? { reviewWindowUntil: next.at.toISOString(), review: { ...note, nextCheckAt: next.at.toISOString() } } : {}),
        }
      : null;
    await pool.query(
      `UPDATE analytics_reviews SET status = $2, outcome = $3, decision_id = $4, summary = $5, run_id = $6,
         error_code = $7, updated_at = NOW() WHERE id = $1`,
      [review.id, status, outcome, decisionId, stored ? JSON.stringify(stored) : null, snapshot.runId, snapshot.error?.code ?? null]
    );
    const doneCheckpoint = status === 'completed' && note?.kind === 'checkpoint' ? note.checkpoint?.checkpoint ?? checkpoint : undefined;
    await this.scheduleNext(userId, probaCampaignId, next.at, nextReason, doneCheckpoint ?? null);
    await this.options.audit.emit(
      {
        action: 'brain.decision_made',
        outcome: status === 'completed' ? 'success' : 'denied',
        userId,
        workspaceId: this.workspaceId,
        goalId: campaign.goalId,
        threadId: campaign.threadId,
        target: { type: 'campaign', id: probaCampaignId },
        ...(snapshot.error?.code ? { errorCode: snapshot.error.code } : {}),
        details: {
          reviewId: review.id,
          runId: snapshot.runId,
          reviewer: 'brain',
          trigger: opts.trigger,
          kind: note?.kind ?? null,
          decision: note?.decision ?? null,
          whyNowOrNotYet: note?.whyNowOrNotYet?.slice(0, 400) ?? null,
          nextCheckAt: next.at.toISOString(),
          nextCheckReason: nextReason.slice(0, 200),
          clamped: next.clamped,
          checkpoint: doneCheckpoint ?? null,
          outcome,
          decisionId,
          grantsSpend: false,
        },
      },
      { bestEffort: true }
    );

    const proposal = asRecord(summary?.proposal);
    if (status === 'completed' && outcome === 'dry_run_proposal' && proposal && decisionId && stored) {
      const reason = [note?.summary, note?.whyNowOrNotYet].filter(Boolean).join(' ').slice(0, 1000) || 'campaign review';
      await this.recordProposal(userId, campaign, review.id, decisionId, stored, proposal, reason, 'brain');
    }
    return { ...review, status, outcome, decisionId, summary: stored };
  }

  private async scheduleNext(userId: string, probaCampaignId: string, at: Date, reason: string, checkpoint: string | null): Promise<void> {
    await pool.query(
      `UPDATE analytics_campaigns SET next_check_at = $3, next_check_reason = $4, last_reviewed_at = $6, wake_event = NULL,
         checkpoints_done = CASE WHEN $5::text IS NULL OR $5 = ANY(checkpoints_done) THEN checkpoints_done ELSE array_append(checkpoints_done, $5::text) END,
         updated_at = NOW()
       WHERE user_id = $1 AND proba_campaign_id = $2`,
      [userId, probaCampaignId, at, reason.slice(0, 500), checkpoint, this.now()]
    );
  }

  /**
   * A pressing event (metrics anomaly, disapproval, spend pace, budget nearly gone, off track) wakes the
   * review early. Urgent events run on the next tick; others wait for the minimum interval since the last review.
   */
  async wake(userId: string, probaCampaignId: string, event: WakeEvent): Promise<AnalyticsCampaign> {
    const campaign = await this.getCampaign(userId, probaCampaignId);
    const at = wakeTime(
      this.now(),
      this.bounds,
      event,
      campaign.lastReviewedAt ? new Date(campaign.lastReviewedAt) : null,
      campaign.nextCheckAt ? new Date(campaign.nextCheckAt) : null
    );
    const result = await pool.query(
      `UPDATE analytics_campaigns SET next_check_at = $4, next_check_reason = $5, wake_event = $6, updated_at = NOW()
       WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3 RETURNING *`,
      [this.workspaceId, userId, probaCampaignId, at, `woken: ${event}`, event]
    );
    await this.options.audit.emit(
      {
        action: 'analytics.queried',
        outcome: 'partial',
        userId,
        workspaceId: this.workspaceId,
        goalId: campaign.goalId,
        threadId: campaign.threadId,
        target: { type: 'campaign', id: probaCampaignId },
        details: { reviewer: 'brain', wakeEvent: event, nextCheckAt: at.toISOString(), grantsSpend: false },
      },
      { bestEffort: true }
    );
    return campaignRow(result.rows[0]);
  }

  // ---------------------------------------------------------------- goal page

  /**
   * One read for the goal page: Now / Next / Spend vs cap / Progress / Recent decisions. Numbers come only
   * from the latest audited review metrics; anything missing is null (unknown), never zero.
   */
  async goalStatus(userId: string, goalId: string): Promise<GoalStatus> {
    const goal = await pool.query(
      `SELECT id, title, status, budget, to_jsonb(g) -> 'approved_plan' AS plan FROM goals g WHERE id = $1 AND user_id = $2`,
      [goalId, userId]
    );
    const g = goal.rows[0];
    if (!g) throw new AnalyticsError('goal_not_found', 'goal not found', 404);
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND goal_id = $3 ORDER BY created_at`,
        [this.workspaceId, userId, goalId]
      )
    ).rows.map(campaignRow);
    const ids = campaigns.map((c) => c.probaCampaignId);
    const reviews = ids.length
      ? (
          await pool.query(
            `SELECT * FROM analytics_reviews WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = ANY($3)
               AND status = 'completed' ORDER BY created_at DESC LIMIT 20`,
            [this.workspaceId, userId, ids]
          )
        ).rows.map(reviewRow)
      : [];
    const proposals = ids.length
      ? (
          await pool.query(
            `SELECT id, review_id, verb, status, created_at FROM analytics_proposals
             WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = ANY($3) ORDER BY created_at DESC LIMIT 20`,
            [this.workspaceId, userId, ids]
          )
        ).rows
      : [];
    const plan = asRecord(g.plan) ?? null;
    const budget = asRecord(g.budget) ?? {};

    // Latest audited metrics per campaign (from the newest completed review that has metrics).
    const latest = new Map<string, Record<string, unknown>[]>();
    for (const r of reviews) {
      const rows = Array.isArray(r.summary?.metrics) ? (r.summary!.metrics as Record<string, unknown>[]) : [];
      if (rows.length > 0 && !latest.has(r.probaCampaignId)) latest.set(r.probaCampaignId, rows);
    }
    const sumOf = (field: string): number | null => {
      if (campaigns.length === 0 || latest.size === 0) return null;
      let seen = false;
      let total = 0;
      for (const rows of latest.values()) {
        for (const row of rows) {
          const v = row[field];
          if (typeof v === 'number' && Number.isFinite(v)) {
            seen = true;
            total += v;
          }
        }
      }
      return seen ? total : null;
    };
    const spent = sumOf('spend');
    const clicks = sumOf('clicks');
    const impressions = sumOf('impressions');
    const conversions = sumOf('conversions');
    const metric = typeof plan?.successMetric === 'string' ? plan.successMetric : null;
    const actual =
      metric === 'clicks' ? clicks
      : metric === 'conversions' || metric === 'signups' ? conversions
      : metric === 'ctr' ? (clicks !== null && impressions ? clicks / impressions : null)
      : metric === 'cpc' ? (spent !== null && clicks ? spent / clicks : null)
      : null;
    const nextRow = campaigns
      .filter((c) => c.reviewEnabled && c.nextCheckAt)
      .sort((a, b) => Date.parse(a.nextCheckAt!) - Date.parse(b.nextCheckAt!))[0];
    const dailyCap = campaigns.every((c) => c.currentDailyBudget !== null) && campaigns.length > 0
      ? campaigns.reduce((t, c) => t + (c.currentDailyBudget ?? 0), 0)
      : null;
    const proposalByReview = new Map(proposals.map((p) => [String(p.review_id), p]));
    const decisions = reviews
      .filter((r) => r.summary?.review)
      .slice(0, 10)
      .map((r) => {
        const note = reviewNoteOf(r.summary)!;
        const p = proposalByReview.get(r.id);
        return {
          at: r.createdAt,
          probaCampaignId: r.probaCampaignId,
          trigger: r.trigger,
          kind: note.kind ?? 'review',
          decision: note.decision ?? null,
          summary: note.summary ?? null,
          whyNowOrNotYet: note.whyNowOrNotYet ?? null,
          nextCheckAt: note.nextCheckAt ?? null,
          nextCheckReason: note.nextCheckReason ?? null,
          checkpoint: (note.checkpoint as Record<string, unknown> | undefined) ?? null,
          proposal: p ? { id: String(p.id), verb: String(p.verb), status: String(p.status) } : null,
        };
      });
    const pending = proposals.filter((p) => p.status === 'pending').length;
    const deliveries = await Promise.all(
      campaigns.map((c) =>
        this.options.delivery
          ? this.options.delivery
              .resolve({
                workspaceId: c.workspaceId || this.workspaceId,
                userId,
                probaCampaignId: c.probaCampaignId,
                platform: c.platform,
                accountId: c.accountId,
                providerCampaignId: c.providerCampaignId,
              })
              .catch(() => null)
          : Promise.resolve(null)
      )
    );
    const liveSumOf = (field: string): number | null => {
      if (campaigns.length === 0) return null;
      let seen = false;
      let total = 0;
      for (const d of deliveries) {
        const v = d?.nativeMetrics?.[field];
        if (typeof v === 'number' && Number.isFinite(v)) {
          seen = true;
          total += v;
        }
      }
      return seen ? total : null;
    };
    const effectiveSpent = spent ?? liveSumOf('spend');
    const effectiveClicks = clicks ?? liveSumOf('clicks');
    const effectiveImpressions = impressions ?? liveSumOf('impressions');
    const effectiveConversions = conversions ?? liveSumOf('conversions');
    const effectiveActual =
      actual ??
      (metric === 'clicks' ? effectiveClicks
      : metric === 'conversions' || metric === 'signups' ? effectiveConversions
      : metric === 'ctr' ? (effectiveClicks !== null && effectiveImpressions ? effectiveClicks / effectiveImpressions : null)
      : metric === 'cpc' ? (effectiveSpent !== null && effectiveClicks ? effectiveSpent / effectiveClicks : null)
      : null);
    return {
      goal: { id: String(g.id), title: String(g.title), status: String(g.status) },
      plan,
      now: {
        state: campaigns.length === 0 ? 'no_campaign' : pending > 0 ? 'awaiting_approval' : 'running',
        campaigns: campaigns.map((c, idx) => ({
          probaCampaignId: c.probaCampaignId,
          ...(c.campaignName ? { campaignName: c.campaignName } : {}),
          platform: c.platform,
          accountId: c.accountId,
          providerCampaignId: c.providerCampaignId,
          currentDailyBudget: c.currentDailyBudget,
          currency: c.currency,
          reviewEnabled: c.reviewEnabled,
          lastReviewedAt: c.lastReviewedAt,
          delivery: deliveries[idx] ?? null,
        })),
        pendingProposals: pending,
      },
      next: nextRow ? { checkAt: nextRow.nextCheckAt!, reason: nextRow.nextCheckReason, probaCampaignId: nextRow.probaCampaignId } : null,
      spend: {
        spent: effectiveSpent,
        dailyCap,
        totalCap: typeof budget.total === 'number' ? budget.total : null,
        currency: campaigns.find((c) => c.currency)?.currency ?? (typeof budget.currency === 'string' ? budget.currency : null),
      },
      progress: {
        metric,
        target: typeof plan?.successTarget === 'number' ? plan.successTarget : null,
        actual: effectiveActual,
        checkpointsDone: [...new Set(campaigns.flatMap((c) => c.checkpointsDone))],
      },
      decisions,
    };
  }

  /**
   * Emergency stop: best-effort pause all live provider campaigns & ads for this user across all platforms.
   */
  async emergencyPauseAll(userId: string): Promise<{ paused: number; failed: number }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND provider_campaign_id IS NOT NULL`,
        [this.workspaceId, userId]
      )
    ).rows.map(campaignRow);
    return this.pauseCampaignList(userId, campaigns, 'emergency_stop');
  }

  /**
   * Manual override: pause every platform campaign belonging to one Proba goal owned by `userId`.
   */
  async pauseGoalCampaigns(
    userId: string,
    goalId: string,
    reason: 'emergency_stop' | 'manual_goal_pause' | 'manual_platform_pause' | 'goal_lifetime_budget_exhausted' = 'manual_goal_pause'
  ): Promise<{ paused: number; failed: number }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND goal_id = $3 AND provider_campaign_id IS NOT NULL`,
        [this.workspaceId, userId, goalId]
      )
    ).rows.map(campaignRow);
    const res = await this.pauseCampaignList(userId, campaigns, reason);
    if (res.paused > 0) {
      await pool.query(`UPDATE goals SET status = 'paused', updated_at = now() WHERE id = $1 AND user_id = $2 AND status = 'active'`, [
        goalId,
        userId,
      ]);
    }
    return res;
  }

  /**
   * Activate / resume every platform campaign belonging to one Proba goal owned by `userId`.
   */
  async resumeGoalCampaigns(userId: string, goalId: string): Promise<{ resumed: number; failed: number }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE user_id = $1 AND goal_id = $2 AND provider_campaign_id IS NOT NULL`,
        [userId, goalId]
      )
    ).rows.map(campaignRow);
    const res = await this.resumeCampaignList(userId, campaigns, 'manual_goal_resume');
    if (res.resumed > 0) {
      await pool.query(
        `UPDATE analytics_campaigns SET review_enabled = TRUE, updated_at = now() WHERE user_id = $1 AND goal_id = $2`,
        [userId, goalId]
      );
      await pool.query(`UPDATE goals SET status = 'active', updated_at = now() WHERE id = $1 AND user_id = $2 AND status = 'paused'`, [
        goalId,
        userId,
      ]);
    }
    return res;
  }

  /**
   * Manual override: pause a single platform campaign owned by `userId`.
   */
  async pauseSingleCampaign(
    userId: string,
    probaCampaignId: string
  ): Promise<{ paused: number; failed: number }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3 AND provider_campaign_id IS NOT NULL`,
        [this.workspaceId, userId, probaCampaignId]
      )
    ).rows.map(campaignRow);
    if (campaigns.length === 0) {
      throw Object.assign(new Error('campaign not found'), { statusCode: 404, code: 'campaign_not_found' });
    }
    return this.pauseCampaignList(userId, campaigns, 'manual_platform_pause');
  }

  /**
   * Activate / resume a single platform campaign owned by `userId`.
   */
  async resumeSingleCampaign(
    userId: string,
    probaCampaignId: string
  ): Promise<{ resumed: number; failed: number }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE user_id = $1 AND proba_campaign_id = $2 AND provider_campaign_id IS NOT NULL`,
        [userId, probaCampaignId]
      )
    ).rows.map(campaignRow);
    if (campaigns.length === 0) {
      throw Object.assign(new Error('campaign not found'), { statusCode: 404, code: 'campaign_not_found' });
    }
    const res = await this.resumeCampaignList(userId, campaigns, 'manual_platform_resume');
    if (res.refused.length > 0 && res.resumed === 0) {
      throw new AnalyticsError(
        'activation_over_caps',
        `Not activated: ${res.refused.map((r) => r.reason).join(', ')}. The campaign stays paused.`,
        409
      );
    }
    if (res.resumed > 0) {
      await pool.query(
        `UPDATE analytics_campaigns SET review_enabled = TRUE, updated_at = now() WHERE user_id = $1 AND proba_campaign_id = $2`,
        [userId, probaCampaignId]
      );
      await pool.query(
        `UPDATE goals SET status = 'active', updated_at = now() WHERE id = $1 AND user_id = $2 AND status = 'paused'`,
        [campaigns[0]!.goalId, userId]
      );
    }
    return res;
  }

  /**
   * Manual override: cancel a single platform campaign owned by `userId`.
   * Pauses the provider campaign, rejects its pending proposals, and stops its scheduled reviews,
   * leaving any other platform campaigns under the same goal untouched.
   */
  async cancelSingleCampaign(
    userId: string,
    probaCampaignId: string
  ): Promise<{ probaCampaignId: string; paused: number; failed: number; proposalsCancelled: number }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3`,
        [this.workspaceId, userId, probaCampaignId]
      )
    ).rows.map(campaignRow);
    if (campaigns.length === 0) {
      throw Object.assign(new Error('campaign not found'), { statusCode: 404, code: 'campaign_not_found' });
    }
    const live = campaigns.filter((c) => Boolean(c.providerCampaignId));
    const { paused, failed } = await this.pauseCampaignList(userId, live, 'manual_platform_pause');

    await pool.query(
      `UPDATE analytics_campaigns
       SET review_enabled = false, updated_at = now()
       WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3`,
      [this.workspaceId, userId, probaCampaignId]
    );

    const propRes = await pool.query(
      `UPDATE analytics_proposals
       SET status = 'rejected', decided_at = now()
       WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3 AND status = 'pending'`,
      [this.workspaceId, userId, probaCampaignId]
    );

    return {
      probaCampaignId,
      paused,
      failed,
      proposalsCancelled: propRes.rowCount ?? 0,
    };
  }

  /**
   * Manual override: cancel an entire goal owned by `userId`.
   * Pauses all live provider campaigns, rejects pending proposals, disables future bot reviews,
   * and marks the goal `cancelled` while preserving all historical data, metrics, and thread logs.
   */
  async cancelGoal(
    userId: string,
    goalId: string
  ): Promise<{ goalId: string; status: 'cancelled' | 'inactive'; paused: number; failed: number; proposalsCancelled: number }> {
    const goalRes = await pool.query(
      `SELECT id, title, status, thread_id FROM goals WHERE id = $1 AND user_id = $2`,
      [goalId, userId]
    );
    const goal = goalRes.rows[0] as { id: string; title: string; status: string; thread_id: string } | undefined;
    if (!goal) throw new AnalyticsError('goal_not_found', 'goal not found', 404);

    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND goal_id = $3`,
        [this.workspaceId, userId, goalId]
      )
    ).rows.map(campaignRow);
    const nextStatus: 'cancelled' | 'inactive' = campaigns.length === 0 ? 'inactive' : 'cancelled';
    const liveCampaigns = campaigns.filter((c) => Boolean(c.providerCampaignId));
    const { paused, failed } = await this.pauseCampaignList(userId, liveCampaigns, 'manual_goal_pause');

    await pool.query(
      `UPDATE analytics_campaigns
       SET review_enabled = false, updated_at = now()
       WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND goal_id = $3`,
      [this.workspaceId, userId, goalId]
    );

    let proposalsCancelled = 0;
    const ids = campaigns.map((c) => c.probaCampaignId);
    if (ids.length > 0) {
      const propRes = await pool.query(
        `UPDATE analytics_proposals
         SET status = 'rejected', decided_at = now()
         WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = ANY($3) AND status = 'pending'`,
        [this.workspaceId, userId, ids]
      );
      proposalsCancelled = propRes.rowCount ?? 0;
    }

    await pool.query(
      `UPDATE goals SET status = $3, updated_at = now() WHERE id = $1 AND user_id = $2`,
      [goalId, userId, nextStatus]
    );

    try {
      const seqRes = await pool.query<{ seq: number }>('SELECT get_next_event_seq($1) as seq', [userId]);
      const seq = seqRes.rows[0]?.seq;
      if (seq !== undefined) {
        const evRes = await pool.query<{ id: string }>(
          `INSERT INTO events (user_id, seq, type, thread_id, payload, fallback_text)
           VALUES ($1, $2, 'goal_updated', $3, $4::jsonb, $5)
           RETURNING id`,
          [userId, seq, goal.thread_id, JSON.stringify({ goalId, status: nextStatus }), `${goal.title} (${nextStatus})`]
        );
        const eventId = evRes.rows[0]?.id;
        if (eventId) {
          await pool.query('INSERT INTO outbox (user_id, event_id) VALUES ($1, $2)', [userId, eventId]);
        }
      }
    } catch {
      // Best-effort live UI stream notification; DB goal status is already updated.
    }

    await this.options.audit.emit(
      {
        action: 'goal.status_changed',
        outcome: 'success',
        userId,
        workspaceId: this.workspaceId,
        goalId,
        threadId: goal.thread_id,
        target: { type: 'goal', id: goalId },
        tags: ['manual_goal_cancel'],
        details: {
          goalId,
          from: goal.status,
          to: nextStatus,
          paused,
          failed,
          proposalsCancelled,
          grantsSpend: false,
        },
      },
      { bestEffort: true }
    );

    return { goalId, status: nextStatus, paused, failed, proposalsCancelled };
  }

  private async pauseCampaignList(
    userId: string,
    campaigns: AnalyticsCampaign[],
    reasonTag: 'emergency_stop' | 'manual_goal_pause' | 'manual_platform_pause' | 'goal_lifetime_budget_exhausted'
  ): Promise<{ paused: number; failed: number }> {
    const pauseFn = this.options.delivery?.pauseCampaign?.bind(this.options.delivery);
    if (!pauseFn) return { paused: 0, failed: 0 };
    let paused = 0;
    let failed = 0;
    for (const c of campaigns) {
      const res = await pauseFn({
        workspaceId: c.workspaceId || this.workspaceId,
        userId,
        probaCampaignId: c.probaCampaignId,
        platform: c.platform,
        accountId: c.accountId,
        providerCampaignId: c.providerCampaignId,
      });
      if (res.ok) {
        paused += 1;
        await this.options.audit.emit(
          {
            action: 'campaign.paused',
            outcome: 'success',
            userId,
            workspaceId: this.workspaceId,
            goalId: c.goalId,
            threadId: c.threadId,
            target: { type: 'campaign', id: c.probaCampaignId },
            tags: [reasonTag],
            details: {
              probaCampaignId: c.probaCampaignId,
              platform: c.platform,
              providerCampaignId: c.providerCampaignId,
              adsPaused: res.adsPaused,
              emergencyStop: reasonTag === 'emergency_stop',
              manualOverride: reasonTag !== 'emergency_stop',
              grantsSpend: false,
            },
          },
          { bestEffort: true }
        );
      } else {
        failed += 1;
      }
    }
    return { paused, failed };
  }

  /**
   * One-click launch: activate the one campaign the operator's grant created, only within the
   * amounts the click approved (and the goal's caps). Returns why not, instead of throwing.
   */
  async activateWithGrant(input: {
    userId: string;
    goalId: string;
    probaCampaignId: string;
    grant: OneClickBinding;
  }): Promise<{ ok: boolean; reason?: string }> {
    const campaigns = (
      await pool.query(
        `SELECT * FROM analytics_campaigns WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3 AND goal_id = $4 AND provider_campaign_id IS NOT NULL`,
        [this.workspaceId, input.userId, input.probaCampaignId, input.goalId]
      )
    ).rows.map(campaignRow);
    if (campaigns.length !== 1) return { ok: false, reason: 'campaign_not_found' };
    const res = await this.resumeCampaignList(input.userId, campaigns, 'one_click_launch', input.grant);
    if (res.resumed !== 1) return { ok: false, reason: res.refused[0]?.reason ?? 'activation_failed' };
    await pool.query(
      `UPDATE analytics_campaigns SET review_enabled = TRUE, updated_at = now() WHERE (workspace_id = $1 OR workspace_id = 'ws_' || user_id) AND user_id = $2 AND proba_campaign_id = $3`,
      [this.workspaceId, input.userId, input.probaCampaignId]
    );
    await pool.query(`UPDATE goals SET status = 'active', updated_at = now() WHERE id = $1 AND user_id = $2`, [input.goalId, input.userId]);
    return { ok: true };
  }

  /** Server-side cap guard: why this campaign may not be activated now, or null. */
  private async activationRefusal(userId: string, c: AnalyticsCampaign, grant?: OneClickBinding): Promise<string | null> {
    const goal = (
      await pool.query<{ budget: unknown; plan: unknown }>(
        `SELECT budget, approved_plan AS plan FROM goals WHERE id = $1 AND user_id = $2`,
        [c.goalId, userId]
      )
    ).rows[0];
    if (!goal) return 'goal_not_found';
    const budget = asRecord(goal.budget) ?? {};
    const plan = asRecord(goal.plan) ?? {};
    const approvedDaily =
      typeof plan.dailyBudget === 'number' ? plan.dailyBudget : typeof budget.daily === 'number' ? budget.daily : null;
    const totalCap = typeof budget.total === 'number' ? budget.total : null;
    const summary = await this.latestCompletedSummary(userId, c.probaCampaignId);
    const rows = Array.isArray(summary?.metrics) ? (summary!.metrics as Record<string, unknown>[]) : [];
    const spent = rows.length ? rows.reduce((t, r) => t + (typeof r.spend === 'number' ? r.spend : 0), 0) : null;
    const base = activationCapRefusal({
      campaign: { platform: c.platform, providerCampaignId: c.providerCampaignId, currentDailyBudget: c.currentDailyBudget, currency: c.currency },
      approvedDaily,
      totalCap,
      spent,
      grant,
    });
    if (base) return base;
    // Goal daily cap across cells: Ads frees a paused cell's daily allocation, and this resume goes straight to the
    // provider, so the Hub checks the goal's live total itself before turning a cell back on.
    // For total-budget goals (e.g. £10 total -> derived daily 1.42), the approved plan's dailyBudget
    // (e.g. £5/day over 2 days) is the effective daily cap within totalCap.
    const rawBudgetDaily = typeof budget.daily === 'number' && budget.daily > 0 ? budget.daily : null;
    const goalDaily =
      totalCap !== null && approvedDaily !== null && (rawBudgetDaily === null || approvedDaily > rawBudgetDaily)
        ? approvedDaily
        : rawBudgetDaily;
    if (goalDaily !== null && this.options.delivery) {
      let others = 0;
      for (const o of (await this.listCampaigns(userId)).filter((k) => k.goalId === c.goalId && k.probaCampaignId !== c.probaCampaignId)) {
        const st = await this.options.delivery
          .resolve({ workspaceId: o.workspaceId || this.workspaceId, userId, probaCampaignId: o.probaCampaignId, platform: o.platform, accountId: o.accountId, providerCampaignId: o.providerCampaignId })
          .catch(() => null);
        // Unknown state counts as live: fail closed.
        if (st?.state !== 'paused' && st?.state !== 'rejected') others += o.currentDailyBudget ?? 0;
      }
      if (others + (c.currentDailyBudget ?? 0) > goalDaily + 1e-9) return 'goal_daily_cap_exceeded';
    }
    return null;
  }

  private async resumeCampaignList(
    userId: string,
    campaigns: AnalyticsCampaign[],
    reasonTag: 'manual_goal_resume' | 'manual_platform_resume' | 'one_click_launch',
    grant?: OneClickBinding
  ): Promise<{ resumed: number; failed: number; refused: Array<{ probaCampaignId: string; reason: string }> }> {
    const resumeFn = this.options.delivery?.resumeCampaign?.bind(this.options.delivery);
    const refused: Array<{ probaCampaignId: string; reason: string }> = [];
    if (!resumeFn) return { resumed: 0, failed: 0, refused };
    let resumed = 0;
    let failed = 0;
    for (const c of campaigns) {
      const refusal = await this.activationRefusal(userId, c, grant);
      if (refusal) {
        refused.push({ probaCampaignId: c.probaCampaignId, reason: refusal });
        await this.options.audit.emit(
          {
            action: 'campaign.resumed',
            outcome: 'denied',
            userId,
            workspaceId: this.workspaceId,
            goalId: c.goalId,
            threadId: c.threadId,
            target: { type: 'campaign', id: c.probaCampaignId },
            tags: [reasonTag],
            errorCode: refusal,
            details: { probaCampaignId: c.probaCampaignId, platform: c.platform, reason: refusal },
          },
          { bestEffort: true }
        );
        continue;
      }
      const res = await resumeFn({
        workspaceId: c.workspaceId || this.workspaceId,
        userId,
        probaCampaignId: c.probaCampaignId,
        platform: c.platform,
        accountId: c.accountId,
        providerCampaignId: c.providerCampaignId,
      });
      if (res.ok) {
        resumed += 1;
        await this.options.audit.emit(
          {
            action: 'campaign.resumed',
            outcome: 'success',
            userId,
            workspaceId: this.workspaceId,
            goalId: c.goalId,
            threadId: c.threadId,
            target: { type: 'campaign', id: c.probaCampaignId },
            tags: [reasonTag],
            details: {
              probaCampaignId: c.probaCampaignId,
              platform: c.platform,
              providerCampaignId: c.providerCampaignId,
              adsResumed: res.adsResumed,
              manualOverride: reasonTag !== 'one_click_launch',
              ...(grant ? { via: 'one_click_grant', grantedDaily: grant.dailyBudget, grantedLifetime: grant.lifetimeBudget } : {}),
            },
          },
          { bestEffort: true }
        );
      } else {
        failed += 1;
      }
    }
    return { resumed, failed, refused };
  }

  // ---------------------------------------------------------------- helpers

  private async callGateway(request: GatewayRunRequest, campaign?: AnalyticsCampaign): Promise<GatewayRunSnapshot> {
    const wsId = campaign?.workspaceId || request.workspaceId || this.workspaceId;
    const token = await this.options.serviceTokens.mint({
      workspaceId: wsId,
      ttlSeconds: this.options.tokenTtlSeconds,
    });
    const goalId = request.goalId ?? campaign?.goalId;
    const threadId = request.threadId ?? campaign?.threadId;
    if (this.options.assertions && goalId && threadId) {
      const { token: actAs } = await this.options.assertions.mint({
        userId: request.userId,
        workspaceId: wsId,
        goalId,
        threadId,
        scopes: ['context:build'],
      });
      request.actAsAssertion = actAs;
    }
    return this.options.client.createRun(request, token);
  }

  async emitEpisodeSummary(input: EpisodeSummaryInput): Promise<void> {
    await emitEpisodeSummaryAudit(this.options.audit, this.workspaceId, input);
  }

  private async audit(
    client: PoolClient,
    userId: string,
    row: Record<string, unknown>,
    action:
      | 'approval.granted'
      | 'approval.rejected'
      | 'approval.expired'
      | 'campaign.paused'
      | 'campaign.budget_changed'
      | 'tool.failed',
    outcome: 'success' | 'denied' | 'failure',
    details: Record<string, unknown>,
    errorCode?: string
  ): Promise<void> {
    await this.options.audit.emit(
      {
        action,
        outcome,
        userId,
        workspaceId: this.workspaceId,
        goalId: String(row.goal_id),
        threadId: String(row.thread_id),
        target: { type: 'proposal', id: String(row.id) },
        ...(errorCode ? { errorCode } : {}),
        details: {
          probaCampaignId: row.proba_campaign_id,
          platform: row.platform,
          ...(row.account_id ? { accountId: row.account_id } : {}),
          decisionId: row.decision_id,
          grantsSpend: false,
          ...details,
        },
      },
      { tx: client }
    );
  }
}

function rank(m: RebalanceMove): number {
  if (m.kind === 'pause') return 0;
  if (m.kind === 'set_budget') return m.to < m.from ? 1 : 2;
  return 3;
}

export const EPISODE_SUMMARY_MAX_CHARS = 400;

export interface EpisodeSummaryInput {
  userId: string;
  goalId: string;
  threadId?: string;
  wakeKind: 'handle_execution_feedback' | 'autonomous_signal';
  reason: string;
  platform?: string;
  remainingGoalTotal?: number | null;
  currency?: string;
  outcome: 'success' | 'failure';
  actionTaken?: string;
}

/** Build a compact (<= 400 chars) episode summary for proba-memory rolling history. */
export function buildEpisodeSummaryText(input: EpisodeSummaryInput): string {
  const parts = [
    `[${input.wakeKind}]`,
    `goal=${input.goalId}`,
    ...(input.platform ? [`platform=${input.platform}`] : []),
    `reason=${input.reason}`,
    ...(input.remainingGoalTotal !== undefined && input.remainingGoalTotal !== null
      ? [`remaining=${input.currency ?? ''}${input.remainingGoalTotal}`]
      : []),
    `outcome=${input.outcome}`,
    ...(input.actionTaken ? [`action=${input.actionTaken}`] : []),
  ];
  return parts.join(' ').slice(0, EPISODE_SUMMARY_MAX_CHARS);
}

/** Emit a compact Episode Summary audit event so proba-memory persists rolling compressed history. */
export async function emitEpisodeSummaryAudit(
  audit: HubAudit,
  workspaceId: string,
  input: EpisodeSummaryInput
): Promise<void> {
  const summary = buildEpisodeSummaryText(input);
  await audit.emit(
    {
      action: 'brain.decision_made',
      outcome: input.outcome,
      userId: input.userId,
      workspaceId,
      goalId: input.goalId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      target: { type: 'goal', id: input.goalId },
      tags: ['episode_summary', input.wakeKind],
      details: {
        job: 'episode_summary',
        wakeKind: input.wakeKind,
        reason: input.reason,
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.remainingGoalTotal !== undefined ? { remainingGoalTotal: input.remainingGoalTotal } : {}),
        summary,
        grantsSpend: false,
      },
    },
    { bestEffort: true }
  );
}
