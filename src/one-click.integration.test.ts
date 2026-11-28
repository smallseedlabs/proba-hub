/**
 * One-click launch invariants: ONE operator click (a consumed spend-approval token on the plan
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

const plan = { platform: 'meta', successMetric: 'clicks', successTarget: 100, durationDays: 7, dailyBudget: 5, reasons: { platform: 'chose meta because the link is on Instagram' } };
const draft = {
  type: 'TEXT',
  headline: 'See the new clip',
  body: 'Thirty seconds, worth it.',
  landingPageUrl: URL_,
  claims: [],
  targeting: { geolocations: ['GB'], ageMin: 18, ageMax: 44, languages: ['EN'] },
  plan,
};
let createArgs: Record<string, unknown> = {};
const answers = new Map<string, number>();
const resumed: string[] = [];

const brain: BrainPort = {
  process: async (command, context) => {
    const threadId = String(command.threadId);
    if (command.type === 'send_message') {
      return [{ type: 'tool_call', tool: 'creative.draft_post', parameters: draft, needsApproval: true, risk: 'medium' }];
    }
    if (command.type === 'answer_ask') {
      const n = (answers.get(threadId) ?? 0) + 1;
      answers.set(threadId, n);
      if (n === 1) {
        return [
          {
            type: 'tool_call',
            tool: 'ads.create_campaign',
            parameters: createArgs,
            needsApproval: true,
            risk: 'high',
            costImpact: { current: 0, proposed: Number(createArgs.dailyBudget) },
          },
        ];
      }
      // The approved create ran: Ads created it PAUSED and the Hub registered it.
      const goal = (await pool.query<{ id: string; user_id: string }>('SELECT id, user_id FROM goals WHERE thread_id = $1', [threadId])).rows[0]!;
      await pool.query(
        `INSERT INTO analytics_campaigns (workspace_id, user_id, proba_campaign_id, goal_id, thread_id, platform, provider_campaign_id, current_daily_budget, currency)
         VALUES ($1, $2, $3, $4, $5, 'meta', $6, $7, 'GBP')`,
        [config.audit.workspaceId, goal.user_id, randomUUID(), goal.id, threadId, `dry_${randomUUID().slice(0, 8)}`, createArgs.dailyBudget]
      );
      void context;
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
    [user.userId, user.threadId, JSON.stringify({ daily: 5, total: 35, currency: 'GBP' }), JSON.stringify({ landingPageUrl: URL_ })]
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

const binding = { dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', landingPageUrl: URL_, platform: 'meta', activate: true };

async function asksOf(user: TestUser) {
  return (await pool.query<{ id: string; status: string; title: string }>('SELECT id, status, title FROM asks WHERE thread_id = $1 ORDER BY created_at', [user.threadId])).rows;
}

describe('one-click launch', () => {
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
        // Ads creates every campaign PAUSED; a cell delivers only once it was resumed.
        resolve: async (input: { probaCampaignId: string }) => ({ state: resumed.includes(input.probaCampaignId) ? 'delivering' : 'paused' }),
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

  it('one click = plan approved + the matching create approved + that campaign activated, with one token', async () => {
    createArgs = { name: 'Promo', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'meta', targeting: draft.targeting };
    const user = await createTestUser(app, 'one-click-ok');
    await goalFor(user);
    const askId = await planCard(user);
    const before = resumed.length;
    const token = await mint(user, askId);
    const res = await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: binding } });
    expect(res.status).toBe(202);
    await waitUntil(async () => (await pool.query(`SELECT 1 FROM launch_grants WHERE thread_id = $1 AND status IN ('used','failed')`, [user.threadId])).rowCount === 1, { timeout: 10000, message: 'grant settled' });
    const grant = (await pool.query('SELECT status, failure_reason, create_ask_id, proba_campaign_id FROM launch_grants WHERE thread_id = $1', [user.threadId])).rows[0];
    expect(grant).toMatchObject({ status: 'used', failure_reason: null });
    const asks = await asksOf(user);
    expect(asks).toHaveLength(2);
    expect(asks.every((a) => a.status === 'answered')).toBe(true);
    expect(asks[1]!.id).toBe(grant.create_ask_id);
    expect(resumed.length - before).toBe(1);
    expect(resumed.at(-1)).toBe(grant.proba_campaign_id);
    const minted = await pool.query('SELECT consumed_at FROM approval_tokens WHERE user_id = $1', [user.userId]);
    expect(minted.rows).toHaveLength(1);
    expect(minted.rows[0].consumed_at).not.toBeNull();
    const ui = await pool.query<{ props: Record<string, unknown> }>(
      `SELECT u.props FROM events e JOIN ui_payloads u ON u.id = e.ui_payload_id WHERE e.payload->>'askId' = $1`,
      [grant.create_ask_id]
    );
    expect(ui.rows[0]!.props).toMatchObject({ toolName: 'ads.create_campaign', dailyBudget: 5, lifetimeBudget: 35, currency: 'GBP', platform: 'meta', landingPageUrl: URL_, createsPaused: true });
  });

  it('without a consumed approval token the one-click binding is refused and nothing is approved', async () => {
    const user = await createTestUser(app, 'one-click-notoken');
    await goalFor(user);
    const askId = await planCard(user);
    const res = await command(user, 'answer_ask', { askId, choice: 'approve', values: { oneClick: binding } });
    expect(res.status).toBe(403);
    expect((await asksOf(user))[0]!.status).toBe('pending');
    expect((await pool.query('SELECT 1 FROM launch_grants WHERE thread_id = $1', [user.threadId])).rowCount).toBe(0);
  });

  it('a click whose amounts differ from the plan approves nothing', async () => {
    const user = await createTestUser(app, 'one-click-mismatch');
    await goalFor(user);
    const askId = await planCard(user);
    const token = await mint(user, askId);
    const res = await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: { ...binding, dailyBudget: 6, lifetimeBudget: 42 } } });
    await waitForCommandStatus(user.userId, res.clientMsgId, 'processed', { timeout: 10000 });
    expect((await asksOf(user))[0]!.status).toBe('pending');
    expect((await pool.query('SELECT 1 FROM launch_grants WHERE thread_id = $1', [user.threadId])).rowCount).toBe(0);
  });

  it('a create that drifts from the click (more per day) is NOT auto-approved; it waits for the operator, nothing activates', async () => {
    createArgs = { name: 'Promo', landingPageUrl: URL_, dailyBudget: 10, currency: 'GBP', platform: 'meta' };
    const user = await createTestUser(app, 'one-click-drift');
    await goalFor(user);
    const askId = await planCard(user);
    const before = resumed.length;
    const token = await mint(user, askId);
    const res = await command(user, 'answer_ask', { askId, choice: 'approve', approvalToken: token, values: { oneClick: binding } });
    await waitForCommandStatus(user.userId, res.clientMsgId, 'processed', { timeout: 10000 });
    const asks = await asksOf(user);
    expect(asks.map((a) => a.status)).toEqual(['answered', 'pending']);
    const grant = (await pool.query('SELECT status, create_ask_id FROM launch_grants WHERE thread_id = $1', [user.threadId])).rows[0];
    // The cell grant is not spent on a create it does not match; it stays bound to its own amounts and expires.
    expect(grant).toMatchObject({ status: 'pending', create_ask_id: null });
    expect(resumed.length).toBe(before);
  });

  it('the Activate button is cap-guarded on the server: a campaign above the approved daily budget is refused (409) and not resumed', async () => {
    const user = await createTestUser(app, 'manual-resume-cap');
    const goalId = await goalFor(user);
    await pool.query(`UPDATE goals SET approved_plan = $2 WHERE id = $1`, [goalId, JSON.stringify(plan)]);
    const ok = randomUUID();
    const over = randomUUID();
    for (const [id, daily] of [[ok, 5], [over, 9]] as const) {
      await pool.query(
        `INSERT INTO analytics_campaigns (workspace_id, user_id, proba_campaign_id, goal_id, thread_id, platform, provider_campaign_id, current_daily_budget, currency)
         VALUES ($1, $2, $3, $4, $5, 'meta', $6, $7, 'GBP')`,
        [config.audit.workspaceId, user.userId, id, goalId, user.threadId, `dry_${id.slice(0, 8)}`, daily]
      );
    }
    const before = resumed.length;
    const refused = await app.inject({ method: 'POST', url: `/v1/campaigns/${over}/resume`, headers: { authorization: `Bearer ${user.token}` } });
    expect(refused.statusCode).toBe(409);
    expect(resumed.length).toBe(before);
    const allowed = await app.inject({ method: 'POST', url: `/v1/campaigns/${ok}/resume`, headers: { authorization: `Bearer ${user.token}` } });
    expect(allowed.statusCode).toBe(200);
    expect(resumed.at(-1)).toBe(ok);
  });
});
