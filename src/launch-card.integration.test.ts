/**
 * The card that creates a campaign says what it spends, where people land, on which platform,
 * and that it is created PAUSED — and it can only point at the operator-entered URL.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { pool } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createTestUser, waitForCommandStatus, type TestUser } from './test-helpers.js';
import type { BrainPort } from './types.js';

const URL_ = 'https://example.com/promo';
let createArgs: Record<string, unknown> = {};
const brain: BrainPort = {
  process: async () => [
    { type: 'tool_call', tool: 'ads.create_campaign', parameters: createArgs, needsApproval: true, risk: 'high', costImpact: { current: 0, proposed: Number(createArgs.dailyBudget) } },
  ],
} as BrainPort;

let app: FastifyInstance;

async function send(user: TestUser) {
  await pool.query(
    `INSERT INTO goals (user_id, thread_id, title, description, budget, user_supplied_input) VALUES ($1, $2, 'Promote', 'More views', $3, $4)`,
    [user.userId, user.threadId, JSON.stringify({ daily: 5, total: 35, currency: 'GBP' }), JSON.stringify({ landingPageUrl: URL_ })]
  );
  const clientMsgId = randomUUID();
  await app.inject({
    method: 'POST',
    url: '/v1/commands',
    headers: { authorization: `Bearer ${user.token}` },
    payload: { kind: 'command', clientMsgId, type: 'send_message', threadId: user.threadId, payload: { text: 'go' }, sentAt: new Date().toISOString() },
  });
  await waitForCommandStatus(user.userId, clientMsgId, 'processed', { timeout: 10000 });
}

describe('launch card (ads.create_campaign ask)', () => {
  beforeAll(async () => {
    await runMigrations();
    app = await buildApp({ startBackgroundJobs: false, brain });
  });
  afterAll(async () => {
    await app.close();
  });

  it('carries toolName, daily and lifetime budget, currency, platform, destination, end date and says PAUSED', async () => {
    createArgs = { name: 'Promo', landingPageUrl: URL_, dailyBudget: 5, currency: 'GBP', platform: 'meta', targeting: { geolocations: ['GB'], ageMin: 18 } };
    const user = await createTestUser(app, 'launch-card');
    await send(user);
    const row = (
      await pool.query<{ title: string; description: string; props: Record<string, unknown> }>(
        `SELECT a.title, a.description, u.props FROM asks a JOIN events e ON e.payload->>'askId' = a.id::text JOIN ui_payloads u ON u.id = e.ui_payload_id WHERE a.thread_id = $1`,
        [user.threadId]
      )
    ).rows[0]!;
    expect(row.title).toBe('Approve spend & launch on Meta: GBP 5/day');
    expect(row.description).toMatch(/PAUSED/);
    expect(row.description).not.toMatch(/\\blive\\b/i);
    expect(row.props).toMatchObject({
      toolName: 'ads.create_campaign',
      dailyBudget: 5,
      lifetimeBudget: 35,
      currency: 'GBP',
      platform: 'meta',
      landingPageUrl: URL_,
      createsPaused: true,
      runDays: 7,
      targeting: { geolocations: ['GB'], ageMin: 18 },
    });
    expect(typeof row.props.endDate).toBe('string');
  });

  it('a create pointing anywhere but the operator URL never becomes a card', async () => {
    createArgs = { name: 'Promo', landingPageUrl: 'https://elsewhere.example/x', dailyBudget: 5, currency: 'GBP', platform: 'meta' };
    const user = await createTestUser(app, 'launch-card-url');
    await send(user);
    const asks = await pool.query('SELECT 1 FROM asks WHERE thread_id = $1', [user.threadId]);
    expect(asks.rowCount).toBe(0);
  });
});
