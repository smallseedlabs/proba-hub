import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('GET /v1/billing/summary and multi-tenant workspace isolation', () => {
  const prevMultiTenant = process.env.HUB_MULTI_TENANT;
  const prevMonthly = process.env.HUB_MONTHLY_SPEND_CAP;
  const prevDaily = process.env.HUB_DAILY_SPEND_CAP;

  beforeEach(() => {
    vi.resetModules();
    delete process.env.HUB_MULTI_TENANT;
    delete process.env.HUB_MONTHLY_SPEND_CAP;
    delete process.env.HUB_DAILY_SPEND_CAP;
  });

  afterEach(() => {
    if (prevMultiTenant === undefined) delete process.env.HUB_MULTI_TENANT;
    else process.env.HUB_MULTI_TENANT = prevMultiTenant;
    if (prevMonthly === undefined) delete process.env.HUB_MONTHLY_SPEND_CAP;
    else process.env.HUB_MONTHLY_SPEND_CAP = prevMonthly;
    if (prevDaily === undefined) delete process.env.HUB_DAILY_SPEND_CAP;
    else process.env.HUB_DAILY_SPEND_CAP = prevDaily;
  });

  it('returns configured caps, currency, and DB monthly spend for default workspace', async () => {
    process.env.HUB_MONTHLY_SPEND_CAP = '5000';
    process.env.HUB_DAILY_SPEND_CAP = '250';
    const userId = '11111111-1111-4111-8111-111111111111';

    vi.doMock('../db/client.js', () => ({
      pool: {
        query: vi.fn(async (sql: string) => {
          if (sql.includes('FROM analytics_campaigns')) {
            return { rows: [{ currency: 'GBP' }], rowCount: 1 };
          }
          if (sql.includes('FROM analytics_reviews')) {
            return {
              rows: [
                { summary: { metrics: [{ spend: 42.5 }, { spend: 17.25 }] } },
                { summary: { metrics: { spend: 10.25 } } },
              ],
              rowCount: 2,
            };
          }
          return { rows: [], rowCount: 0 };
        }),
      },
    }));

    const { billingRoutes } = await import('./billing.js');
    const app = Fastify();
    app.decorate('authenticate', async (req: { user?: { id: string; email: string; name: string } }) => {
      req.user = { id: userId, email: 'owner@example.com', name: 'Owner' };
    });
    await app.register(billingRoutes, { prefix: '/v1', workspaceId: 'seedbed' });

    const res = await app.inject({ method: 'GET', url: '/v1/billing/summary' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      workspaceId: 'seedbed',
      plan: 'managed_growth',
      currency: 'GBP',
      monthlySpendCap: 5000,
      dailySpendCap: 250,
      usedMonthlySpend: 70,
    });
    await app.close();
  });

  it('scopes workspaceId per user when HUB_MULTI_TENANT=true', async () => {
    process.env.HUB_MULTI_TENANT = 'true';
    const userId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    vi.doMock('../db/client.js', () => ({
      pool: {
        query: vi.fn(async (sql: string) => {
          if (sql.includes('FROM goal_creative_variants')) {
            return { rows: [{ spend: '19.50' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      },
    }));

    const { billingRoutes } = await import('./billing.js');
    const { workspacesForUser } = await import('./auth.js');
    expect(workspacesForUser({ id: userId, name: 'Alice' })).toEqual([
      { id: `ws_${userId}`, name: "Alice's Workspace" },
    ]);

    const app = Fastify();
    app.decorate('authenticate', async (req: { user?: { id: string; email: string; name: string } }) => {
      req.user = { id: userId, email: 'alice@example.com', name: 'Alice' };
    });
    await app.register(billingRoutes, { prefix: '/v1', workspaceId: 'seedbed' });

    const res = await app.inject({ method: 'GET', url: '/v1/billing/summary' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      workspaceId: `ws_${userId}`,
      plan: 'managed_growth',
      currency: 'USD',
      monthlySpendCap: 10000,
      dailySpendCap: 1000,
      usedMonthlySpend: 19.5,
    });
    await app.close();
  });
});
