/**
 * Multi-platform one-click invariants: ONE operator click (a consumed spend-approval token on the plan
 * card, bound to the amounts it showed) approves the plan, approves exactly the matching
 * ads.create_campaign, and activates exactly the campaign it created — under the server cap guard.
 * Anything that does not match is never approved on the operator's behalf.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { config } from './config.js';
import { AnalyticsService } from './analytics/service.js';
import { getAudit } from './audit/service.js';
import { pool } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createTestUser, waitForCommandStatus, waitForEvents, waitUntil, type TestUser } from './test-helpers.js';
import { FakeAnalyticsGatewayClient } from './testing/fake-analytics-gateway.js';
import type { BrainPort } from './types.js';

const URL_ = 'https://example.com/promo';
const tokens = { kid: 'hub-gw-1', mint: async () => 'svc.jwt.token' };

const plan = { platform: 'meta', successMetric: 'clicks', successTarget: 100, durationDays: 7, dailyBudget: 10, cells: [{ platform: 'meta', dailyBudget: 5 }, { platform: 'reddit', dailyBudget: 5 }], reasons: { platforms: 'Meta and Reddit at 5/day each' } };
const draft = {
  type: 'TEXT',
  headline: 'See the new clip',
  body: 'Thirty seconds, worth it.',
  landingPageUrl: URL_,
  claims: [],
  targeting: { geolocations: ['GB'], ageMin: 18, ageMax: 44, languages: ['EN'] },
  plan,
};
const answers = new Map<string, number>();
const resumed: string[] = [];

const creates: Array<Record<string, unknown>> = [];
const brain: BrainPort = {
  process: async (command) => {
    const threadId = String(command.threadId);
    if (command.type === 'send_message') {
      return [{ type: 'tool_call', tool: 'creative.draft_post', parameters: draft, needsApproval: true, risk: 'medium' }];
    }
    if (command.type === 'answer_ask') {
      const n = (answers.get(threadId) ?? 0) + 1;
      answers.set(threadId, n);
      const goal = (await pool.query<{ id: string; user_id: string }>('SELECT id, user_id FROM goals WHERE thread_id = $1', [threadId])).rows[0]!;
      // answers 2..: the previous create ran; Ads created it PAUSED and the Hub registered it.
      if (n >= 2 && creates[n - 2]) {
        const prev = creates[n - 2]!;
        await pool.query(
          `INSERT INTO analytics_campaigns (workspace_id, user_id, proba_campaign_id, goal_id, thread_id, platform, provider_campaign_id, current_daily_budget, currency)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'GBP')`,
          [config.audit.workspaceId, goal.user_id, randomUUID(), goal.id, threadId, prev.platform, `dry_${randomUUID().slice(0, 8)}`, prev.dailyBudget]
        );
      }
      const next = creates[n - 1];
      if (next) {
        return [{ type: 'tool_call', tool: 'ads.create_campaign', parameters: next, needsApproval: true, risk: 'high', costImpact: { current: 0, proposed: Number(next.dailyBudget) } }];
      }
      return [{ type: 'reply', text: 'Created PAUSED.' }];
    }
    return [{ type: 'reply', text: 'ok' }];
  },
} as BrainPort;

let app: FastifyInstance;

async function goalFor(user: TestUser): Promise<string> {
  const goal = await pool.query<{ id: string }>(
    `INSERT INTO goals (user_id, thread_id, title, description, budget, user_supplied_input)
     VALUES ($1, $2, 'Promote', 'More views', $3, $4) RETURNING id`,
    [user.userId, user.threadId, JSON.stringify({ daily: 10, total: 70, currency: 'GBP' }), JSON.stringify({ landingPageUrl: URL_ })]
  );
  return goal.rows[0]!.id;
}

async function command(user: TestUser, type: string, payload: Record<string, unknown>) {
  const clientMsgId = randomUUID();
  const res = await app.inject({
    method: 'POST',
    url: '/v1/commands',
    headers: { authorization: `Bearer ${user.token}` },
    payload: { kind: 'command', clientMsgId, type, threadId: user.threadId, payload, sentAt: new Date().toISOString() },
  });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown>, clientMsgId };
}

async function planCard(user: TestUser): Promise<string> {
  const sent = await command(user, 'send_message', { text: 'promote my link' });
  await waitForCommandStatus(user.userId, sent.clientMsgId, 'processed', { timeout: 10000 });
  const events = await waitForEvents(app, user.token, (evs) => evs.some((e) => e.type === 'ask'));
  return String(events.find((e) => e.type === 'ask').payload.askId);
}

async function mint(user: TestUser, askId: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: `/v1/asks/${askId}/approval-token`, headers: { authorization: `Bearer ${user.token}` } });
  return (JSON.parse(res.body) as { token: string }).token;
}

const binding = { cells: [{ platform: 'meta', dailyBudget: 5, lifetimeBudget: 35 }, { platform: 'reddit', dailyBudget: 5, lifetimeBudget: 35 }], currency: 'GBP', landingPageUrl: URL_, activate: true };

async function asksOf(user: TestUser) {
  return (await pool.query<{ id: string; status: string; title: string }>('SELECT id, status, title FROM asks WHERE thread_id = $1 ORDER BY created_at', [user.threadId])).rows;
}

describe('one-click launch across platforms', () => {
  beforeAll(async () => {
    await runMigrations();
    const service = new AnalyticsService({
      client: new FakeAnalyticsGatewayClient(),
      serviceTokens: tokens,
      assertions: null,
      workspaceId: config.audit.workspaceId,
      tokenTtlSeconds: 120,
      cadenceMs: 6 * 60 * 60 * 1000,
      audit: getAudit(),
      delivery: {
        resolve: async () => null,
        resumeCampaign: async (input: { probaCampaignId: string }) => {
          resumed.push(input.probaCampaignId);
          return { ok: true, adsResumed: 1 };
        },
      } as never,
    });
    app = await buildApp({ analytics: service, startBackgroundJobs: false, brain });
  });
  afterAll(async () => {
    await app.close();
  });

  it('one click launches every plan cell: each create auto-approved by its own cell grant, each campaign activated once', async () => {
    creates.length = 0;
    creates.push(
      { name: 'Promo Meta', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'meta', targeting: draft.targeting },
      { name: 'Promo Reddit', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'reddit', targeting: draft.targeting }
    );
    const user = await createTestUser(app, 'one-click-multi');
    await goalFor(user);
    const askId = await planCard(user);
    const before = resumed.length;
    const token = await mint(user, askId);
    const res = await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: binding } });
    expect(res.status).toBe(202);
    await waitUntil(async () => (await pool.query(`SELECT 1 FROM launch_grants WHERE thread_id = $1 AND status = 'used'`, [user.threadId])).rowCount === 2, { timeout: 15000, message: 'both cell grants used' });
    const grants = (await pool.query('SELECT cell_index, status, proba_campaign_id, binding FROM launch_grants WHERE thread_id = $1 ORDER BY cell_index', [user.threadId])).rows;
    expect(grants.map((g) => g.binding.platform)).toEqual(['meta', 'reddit']);
    const asks = await asksOf(user);
    expect(asks).toHaveLength(3);
    expect(asks.every((a) => a.status === 'answered')).toBe(true);
    expect(resumed.length - before).toBe(2);
    expect(new Set(resumed.slice(before))).toEqual(new Set(grants.map((g) => g.proba_campaign_id)));
    const minted = await pool.query('SELECT consumed_at FROM approval_tokens WHERE user_id = $1', [user.userId]);
    expect(minted.rows).toHaveLength(1);
  });

  it('a cell create that does not match its grant waits for the operator; the matching cell still launches', async () => {
    creates.length = 0;
    creates.push(
      { name: 'Promo Meta', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'meta' },
      { name: 'Promo Reddit', landingPageUrl: URL_, dailyBudget: 8, currency: 'GBP', platform: 'reddit' }
    );
    const user = await createTestUser(app, 'one-click-multi-drift');
    await goalFor(user);
    const askId = await planCard(user);
    const before = resumed.length;
    const token = await mint(user, askId);
    await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: binding } });
    await waitUntil(async () => (await pool.query(`SELECT 1 FROM launch_grants WHERE thread_id = $1 AND status = 'used'`, [user.threadId])).rowCount === 1, { timeout: 15000, message: 'meta cell used' });
    await waitUntil(async () => (await asksOf(user)).length === 3, { timeout: 10000, message: 'reddit create card' });
    const asks = await asksOf(user);
    expect(asks.map((a) => a.status)).toEqual(['answered', 'answered', 'pending']);
    expect(resumed.length - before).toBe(1);
  });

  it('a click that omits or changes a cell approves nothing', async () => {
    const user = await createTestUser(app, 'one-click-multi-missing');
    await goalFor(user);
    const askId = await planCard(user);
    const token = await mint(user, askId);
    const res = await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: { ...binding, cells: [binding.cells[0]] } } });
    await waitForCommandStatus(user.userId, res.clientMsgId, 'processed', { timeout: 10000 });
    expect((await asksOf(user))[0]!.status).toBe('pending');
    expect((await pool.query('SELECT 1 FROM launch_grants WHERE thread_id = $1', [user.threadId])).rowCount).toBe(0);
  });

  it('staged plan: one click launches stage 1 only; the stage-2 grant is held (deferred) and an early stage-2 create waits for the operator', async () => {
    const staged = { ...plan, cells: [{ platform: 'meta', dailyBudget: 5 }, { platform: 'reddit', dailyBudget: 5, stage: 2 }], reasons: { platforms: 'start on Meta, add Reddit if Meta earns clicks' } };
    (draft as { plan: unknown }).plan = staged;
    try {
      creates.length = 0;
      creates.push(
        { name: 'Promo Meta', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'meta' },
        { name: 'Promo Reddit early', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'reddit' }
      );
      const user = await createTestUser(app, 'one-click-staged');
      await goalFor(user);
      const askId = await planCard(user);
      const before = resumed.length;
      const token = await mint(user, askId);
      const stagedBinding = { ...binding, cells: [binding.cells[0], { ...binding.cells[1], stage: 2 }] };
      // the click must carry the rollout the card showed
      const wrong = await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: binding } });
      await waitForCommandStatus(user.userId, wrong.clientMsgId, 'processed', { timeout: 10000 });
      expect((await pool.query('SELECT 1 FROM launch_grants WHERE thread_id = $1', [user.threadId])).rowCount).toBe(0);
      const token2 = await mint(user, askId);
      await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token2, values: { oneClick: stagedBinding } });
      await waitUntil(async () => (await pool.query(`SELECT 1 FROM launch_grants WHERE thread_id = $1 AND status = 'used'`, [user.threadId])).rowCount === 1, { timeout: 15000, message: 'stage 1 used' });
      await waitUntil(async () => (await asksOf(user)).length === 3, { timeout: 10000, message: 'early reddit card' });
      const grants = (await pool.query(`SELECT binding->>'platform' AS p, status FROM launch_grants WHERE thread_id = $1 ORDER BY cell_index`, [user.threadId])).rows;
      expect(grants).toEqual([{ p: 'meta', status: 'used' }, { p: 'reddit', status: 'deferred' }]);
      expect((await asksOf(user)).map((a) => a.status)).toEqual(['answered', 'answered', 'pending']);
      expect(resumed.length - before).toBe(1);
    } finally {
      (draft as { plan: unknown }).plan = plan;
    }
  });
});
