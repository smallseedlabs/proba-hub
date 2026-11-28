/**
 * Goal optimiser invariants (REAL: AnalyticsService, Postgres, proposals, launch_grants; FAKE: gateway, delivery, brain expansion).
 * - full mode: moves become pending proposals (owner cards); a raise waits until the cut is decided
 * - one-click: moves execute automatically, cuts first, the live total never above the grant/goal ceiling
 * - a platform-rejected cell is paused; the others keep running
 * - staged rollout: expansion releases only the deferred cell grant and asks the brain once
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { config } from './config.js';
import { AnalyticsService } from './analytics/service.js';
import type { CampaignDeliveryState } from './analytics/delivery.js';
import { getAudit } from './audit/service.js';
import { pool } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createTestUser, type TestUser } from './test-helpers.js';
import { FakeAnalyticsGatewayClient } from './testing/fake-analytics-gateway.js';

const tokens = { kid: 'hub-gw-1', mint: async () => 'svc.jwt.token' };

describe('goal optimiser (FAKE gateway/delivery, real Postgres)', () => {
  const fake = new FakeAnalyticsGatewayClient();
  const states = new Map<string, CampaignDeliveryState>();
  const expansions: Array<{ platform: string; dailyBudget: number }> = [];
  let app: FastifyInstance;
  let service: AnalyticsService;
  let clock = new Date();

  beforeAll(async () => {
    await runMigrations();
    fake.now = () => clock;
    service = new AnalyticsService({
      client: fake,
      serviceTokens: tokens,
      assertions: null,
      workspaceId: config.audit.workspaceId,
      tokenTtlSeconds: 120,
      cadenceMs: 6 * 60 * 60 * 1000,
      audit: getAudit(),
      now: () => clock,
      delivery: {
        resolve: async (i) => ({ state: states.get(i.probaCampaignId) ?? 'delivering' }) as never,
        resumeCampaign: async (i) => {
          states.delete(i.probaCampaignId);
          return { ok: true, adsResumed: 1 };
        },
      },
      expand: async (i) => {
        expansions.push({ platform: i.platform, dailyBudget: i.dailyBudget });
      },
    });
    app = await buildApp({ analytics: service, startBackgroundJobs: false });
  });
  afterAll(async () => {
    await app.close();
  });

  async function goal(user: TestUser, daily: number, plan: Record<string, unknown>): Promise<string> {
    return (
      await pool.query<{ id: string }>(
        `INSERT INTO goals (user_id, thread_id, title, status, budget, approved_plan) VALUES ($1, $2, 'g', 'active', $3, $4) RETURNING id`,
        [user.userId, user.threadId, JSON.stringify({ daily, total: daily * 7, currency: 'GBP' }), JSON.stringify(plan)]
      )
    ).rows[0]!.id;
  }
  async function cell(user: TestUser, goalId: string, platform: string, daily: number, m: { impressions: number; clicks: number; spend: number }) {
    const id = `pc-${randomUUID()}`;
    await service.registerCampaign(user.userId, { goalId, probaCampaignId: id, platform, currentDailyBudget: daily, currency: 'GBP' } as never);
    fake.metrics.set(id, [{ ...m, conversions: 0 }]);
    await service.runReview(user.userId, id, { trigger: 'manual', intent: 'report' });
    return id;
  }
  async function grant(user: TestUser, goalId: string, platform: string, daily: number, status: string, stage?: 2) {
    const ask = (
      await pool.query<{ id: string }>(
        `INSERT INTO asks (thread_id, ask_type, title, risk, questions, status) VALUES ($1, 'action_approval', 'plan', 'high', '[]', 'answered') RETURNING id`,
        [user.threadId]
      )
    ).rows[0]!.id;
    await pool.query(
      `INSERT INTO launch_grants (user_id, thread_id, goal_id, plan_ask_id, binding, status, expires_at) VALUES ($1, $2, $3, $4, $5, $6, NOW() + interval '7 days')`,
      [user.userId, user.threadId, goalId, ask, JSON.stringify({ platform, dailyBudget: daily, lifetimeBudget: daily * 7, currency: 'GBP', landingPageUrl: 'https://x.test/', activate: true, ...(stage ? { stage } : {}) }), status]
    );
  }
  const budgetOf = async (id: string) => Number((await pool.query('SELECT current_daily_budget FROM analytics_campaigns WHERE proba_campaign_id = $1', [id])).rows[0].current_daily_budget);

  it('full mode: the cut is an owner card and the raise waits for it; nothing executes', async () => {
    const user = await createTestUser(app, 'rebal-full');
    const g = await goal(user, 15, { successMetric: 'clicks' });
    const m = await cell(user, g, 'meta', 5, { impressions: 2000, clicks: 40, spend: 5 });
    const r = await cell(user, g, 'reddit', 10, { impressions: 2000, clicks: 10, spend: 5 });
    const before = fake.executed.length;
    const res = await service.rebalanceGoal(user.userId, g, { trigger: 'manual' });
    expect(res.mode).toBe('approval');
    expect(res.moves.map((x) => [x.kind, x.status])).toEqual([['set_budget', 'awaiting_approval'], ['set_budget', 'waits_for_cut']]);
    expect(fake.executed.length).toBe(before);
    expect(await budgetOf(r)).toBe(10);
    expect(await budgetOf(m)).toBe(5);
  });

  it('one-click: cut then raise execute automatically and the live total stays under the grant ceiling', async () => {
    const user = await createTestUser(app, 'rebal-auto');
    const g = await goal(user, 20, { successMetric: 'clicks' });
    await grant(user, g, 'meta', 5, 'used');
    await grant(user, g, 'reddit', 10, 'used');
    const m = await cell(user, g, 'meta', 5, { impressions: 2000, clicks: 40, spend: 5 });
    const r = await cell(user, g, 'reddit', 10, { impressions: 2000, clicks: 10, spend: 5 });
    const res = await service.rebalanceGoal(user.userId, g, { trigger: 'manual' });
    expect(res).toMatchObject({ mode: 'one_click', ceiling: 15 });
    expect(res.moves.map((x) => x.status)).toEqual(['executed', 'executed']);
    expect(await budgetOf(r)).toBe(6);
    expect(await budgetOf(m)).toBe(9);
    expect((await budgetOf(r)) + (await budgetOf(m))).toBeLessThanOrEqual(15);
    const raiseReview = fake.calls.filter((c) => ((c as { command: { payload: Record<string, unknown> } }).command.payload).reviewIntent === 'propose_raise').pop();
    expect(((raiseReview as { command: { payload: Record<string, unknown> } }).command.payload).rebalanceCeiling).toBe(9);
  });

  it('a cell the platform rejected is paused and the other keeps running', async () => {
    const user = await createTestUser(app, 'rebal-reject');
    const g = await goal(user, 10, { successMetric: 'clicks' });
    await grant(user, g, 'meta', 5, 'used');
    await grant(user, g, 'reddit', 5, 'used');
    const m = await cell(user, g, 'meta', 5, { impressions: 50, clicks: 1, spend: 1 });
    const r = await cell(user, g, 'reddit', 5, { impressions: 0, clicks: 0, spend: 0 });
    states.set(r, 'rejected');
    const res = await service.rebalanceGoal(user.userId, g, { trigger: 'manual' });
    expect(res.moves).toEqual([expect.objectContaining({ kind: 'pause', probaCampaignId: r, status: 'executed' })]);
    expect(fake.executed.some((e) => e.verb === 'ads.pause_campaign' && e.args.probaCampaignId === m)).toBe(false);
  });

  it('staged rollout: once the first stage has data and results, the deferred cell grant is released and the brain is asked once', async () => {
    const user = await createTestUser(app, 'rebal-stage');
    const g = await goal(user, 10, { successMetric: 'clicks', cells: [{ platform: 'meta', dailyBudget: 5 }, { platform: 'reddit', dailyBudget: 5, stage: 2 }] });
    await grant(user, g, 'meta', 5, 'used');
    await grant(user, g, 'reddit', 5, 'deferred', 2);
    const m = await cell(user, g, 'meta', 5, { impressions: 100, clicks: 2, spend: 1 });
    expect((await service.rebalanceGoal(user.userId, g, { trigger: 'manual' })).moves).toEqual([]);
    fake.metrics.set(m, [{ impressions: 1500, clicks: 25, spend: 4, conversions: 0 }]);
    clock = new Date(clock.getTime() + 7 * 3_600_000); // next metrics sync window
    await service.runReview(user.userId, m, { trigger: 'manual', intent: 'report' });
    const n = expansions.length;
    const res = await service.rebalanceGoal(user.userId, g, { trigger: 'manual' });
    expect(res.moves).toEqual([expect.objectContaining({ kind: 'expand', platform: 'reddit', status: 'expanding_auto' })]);
    expect(expansions.length).toBe(n + 1);
    const statuses = (await pool.query(`SELECT binding->>'platform' AS p, status FROM launch_grants WHERE goal_id = $1 ORDER BY p`, [g])).rows;
    expect(statuses).toEqual([{ p: 'meta', status: 'used' }, { p: 'reddit', status: 'pending' }]);
    // asked once only
    const again = await service.rebalanceGoal(user.userId, g, { trigger: 'manual' });
    expect(again.moves.map((x) => x.status)).toEqual(['already_requested']);
    expect(expansions.length).toBe(n + 1);
  });

  it('every cell with enough data is recorded as a retrievable outcome example (audit -> memory), with no free text', async () => {
    const user = await createTestUser(app, 'rebal-examples');
    const g = await goal(user, 10, { successMetric: 'clicks' });
    await cell(user, g, 'meta', 5, { impressions: 2000, clicks: 40, spend: 5 });
    await cell(user, g, 'reddit', 5, { impressions: 50, clicks: 0, spend: 0.5 });
    await service.rebalanceGoal(user.userId, g, { trigger: 'manual' });
    const rows = (
      await pool.query(`SELECT payload FROM audit_outbox WHERE payload::text LIKE '%campaign_outcome%' AND payload::text LIKE '%' || $1 || '%'`, [g])
    ).rows.map((r) => r.payload.details ?? r.payload.payload?.details);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ job: 'campaign_outcome', example: true, platform: 'meta', clicks: 40, impressions: 2000, ctr: 0.02 });
  });
  it('a paused cell is resumed only when the goal live total stays under the goal daily cap', async () => {
    const user = await createTestUser(app, 'rebal-resume');
    const g = await goal(user, 10, { successMetric: 'clicks', dailyBudget: 10 });
    const a = await cell(user, g, 'meta', 5, { impressions: 10, clicks: 1, spend: 1 });
    const b = await cell(user, g, 'reddit', 5, { impressions: 10, clicks: 1, spend: 1 });
    await pool.query(`UPDATE analytics_campaigns SET provider_campaign_id = 'prov-' || proba_campaign_id WHERE proba_campaign_id IN ($1, $2)`, [a, b]);
    states.set(a, 'paused');
    await pool.query('UPDATE analytics_campaigns SET current_daily_budget = 10 WHERE proba_campaign_id = $1', [b]);
    await expect(service.resumeSingleCampaign(user.userId, a)).rejects.toMatchObject({ code: 'activation_over_caps' });
    expect(states.get(a)).toBe('paused');
    await pool.query('UPDATE analytics_campaigns SET current_daily_budget = 5 WHERE proba_campaign_id = $1', [b]);
    expect((await service.resumeSingleCampaign(user.userId, a)).resumed).toBe(1);
  });
});
