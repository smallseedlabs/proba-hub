import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createTokenCipher, connectionAad } from './crypto.js';
import { MetaConnectionAdapter } from './meta.js';
import { RedditConnectionAdapter } from './reddit.js';

describe('ConnectionsService Phase 3 commercial readiness', () => {
  const prevMultiTenant = process.env.HUB_MULTI_TENANT;

  beforeEach(() => {
    vi.resetModules();
    delete process.env.HUB_MULTI_TENANT;
  });

  afterEach(() => {
    if (prevMultiTenant === undefined) delete process.env.HUB_MULTI_TENANT;
    else process.env.HUB_MULTI_TENANT = prevMultiTenant;
  });

  function makeCipher() {
    return createTokenCipher(randomBytes(32));
  }

  function makeAudit() {
    return { emit: vi.fn(async () => null) } as never;
  }

  it('rejects selecting an unready Meta ad account with 422 ad_account_billing_unready and allows active/grace accounts', async () => {
    const cipher = makeCipher();
    const userId = '11111111-1111-4111-8111-111111111111';
    const connRow: {
      id: string;
      workspace_id: string;
      provider: string;
      status: string;
      connected_by: string;
      provider_account_id: string | null;
      provider_account_name: string | null;
      available_accounts: Array<Record<string, unknown>>;
      scopes: string[];
      refresh_token_enc: string;
      key_id: string;
      last_error_code: string | null;
      connected_at: Date;
    } = {
      id: 'conn-1',
      workspace_id: 'seedbed',
      provider: 'meta',
      status: 'pending_account',
      connected_by: userId,
      provider_account_id: null,
      provider_account_name: null,
      available_accounts: [
        { id: 'act_unsettled', name: 'Unsettled', account_status: 3, disable_reason: 3, billingReady: false },
        { id: 'act_grace', name: 'Grace', account_status: 9, disable_reason: 0, billingReady: true },
      ],
      scopes: ['ads_management', 'ads_read'],
      refresh_token_enc: cipher.encrypt('tok_1', connectionAad('seedbed', 'meta', 'conn-1')),
      key_id: cipher.keyId,
      last_error_code: null,
      connected_at: new Date('2026-11-29T00:00:00Z'),
    };

    vi.doMock('../db/client.js', () => ({
      pool: {
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes('SELECT * FROM platform_connections')) {
            return { rows: [connRow], rowCount: 1 };
          }
          if (sql.includes('UPDATE platform_connections SET provider_account_id')) {
            connRow.provider_account_id = params[1] as string;
            connRow.provider_account_name = params[2] as string;
            connRow.status = 'connected';
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      },
      transaction: vi.fn(),
    }));

    const { ConnectionsService, ConnectionError } = await import('./service.js');
    const adapter = new MetaConnectionAdapter({ clientId: 'app', clientSecret: 'sec' });
    const service = new ConnectionsService({
      workspaceId: 'seedbed',
      providers: { meta: adapter },
      redirectUris: { meta: 'http://localhost:3300/cb' },
      cipher,
      audit: makeAudit(),
    });

    await expect(service.selectAccount(userId, 'meta', 'act_unsettled')).rejects.toMatchObject({
      name: 'ConnectionError',
      code: 'ad_account_billing_unready',
      statusCode: 422,
    });
    expect(ConnectionError).toBeDefined();

    const ok = await service.selectAccount(userId, 'meta', 'act_grace');
    expect(ok.status).toBe('connected');
    expect(ok.accountId).toBe('act_grace');
  });

  it('discovers Meta pixels best-effort via listMetaPixels and GET /v1/connections/meta/pixels', async () => {
    const cipher = makeCipher();
    const userId = '11111111-1111-4111-8111-111111111111';
    const connRow = {
      id: 'conn-1',
      workspace_id: 'seedbed',
      provider: 'meta',
      status: 'connected',
      connected_by: userId,
      provider_account_id: 'act_123',
      provider_account_name: 'Seedbed Meta',
      available_accounts: [{ id: 'act_123', name: 'Seedbed Meta', account_status: 1, billingReady: true }],
      scopes: ['ads_management', 'ads_read'],
      refresh_token_enc: cipher.encrypt('refresh_tok', connectionAad('seedbed', 'meta', 'conn-1')),
      key_id: cipher.keyId,
      last_error_code: null,
      connected_at: new Date('2026-11-29T00:00:00Z'),
    };

    vi.doMock('../db/client.js', () => ({
      pool: {
        query: vi.fn(async (sql: string) => {
          if (sql.includes('SELECT * FROM platform_connections')) {
            return { rows: [connRow], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      },
      transaction: vi.fn(),
    }));

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('fb_exchange_token')) {
        return new Response(JSON.stringify({ access_token: 'access_tok', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/act_123/adspixels')) {
        return new Response(JSON.stringify({ data: [{ id: 'px_1', name: 'Store Pixel' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const { ConnectionsService } = await import('./service.js');
    const { connectionRoutes } = await import('../routes/connections.js');
    const adapter = new MetaConnectionAdapter({
      clientId: 'app',
      clientSecret: 'sec',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const service = new ConnectionsService({
      workspaceId: 'seedbed',
      providers: { meta: adapter },
      redirectUris: { meta: 'http://localhost:3300/cb' },
      cipher,
      audit: makeAudit(),
    });

    const pixels = await service.listMetaPixels(userId, 'act_123');
    expect(pixels).toEqual([{ id: 'px_1', name: 'Store Pixel' }]);

    const app = Fastify();
    app.decorate('authenticate', async (req: { user?: { id: string; email: string; name: string } }) => {
      req.user = { id: userId, email: 'a@example.com', name: 'A' };
    });
    await app.register(connectionRoutes, { prefix: '/v1', service });
    const res = await app.inject({ method: 'GET', url: '/v1/connections/meta/pixels' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pixels: [{ id: 'px_1', name: 'Store Pixel' }] });
    await app.close();
  });

  it('isolates workspaces per user when HUB_MULTI_TENANT=true so two users never collide with 409 connected_by_other', async () => {
    process.env.HUB_MULTI_TENANT = 'true';
    const cipher = makeCipher();
    const userA = '11111111-1111-4111-8111-111111111111';
    const userB = '22222222-2222-4222-8222-222222222222';
    const rows = [
      {
        id: 'conn-a',
        workspace_id: `ws_${userA}`,
        provider: 'meta',
        status: 'connected',
        connected_by: userA,
        provider_account_id: 'act_a',
        provider_account_name: 'A Meta',
        available_accounts: [],
        scopes: ['ads_management'],
        refresh_token_enc: 'enc',
        key_id: 'test-key',
        last_error_code: null,
        connected_at: new Date('2026-11-29T00:00:00Z'),
      },
    ];

    vi.doMock('../db/client.js', () => ({
      pool: {
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes('SELECT * FROM platform_connections WHERE workspace_id = $1 AND provider = $2')) {
            const match = rows.find((r) => r.workspace_id === params[0] && r.provider === params[1]);
            return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        }),
      },
      transaction: vi.fn(),
    }));

    const { ConnectionsService } = await import('./service.js');
    const { workspaceIdForUser } = await import('../config.js');
    const adapter = new MetaConnectionAdapter({ clientId: 'app', clientSecret: 'sec' });
    const service = new ConnectionsService({
      workspaceId: 'seedbed',
      multiTenant: true,
      providers: { meta: adapter },
      redirectUris: { meta: 'http://localhost:3300/cb' },
      cipher,
      audit: makeAudit(),
    });

    const started = await service.start(userB, 'meta', workspaceIdForUser(userB));
    expect(started.authorizeUrl).toContain('facebook.com');
  });

  it('falls back to managedWorkspaceId for instant_managed workspaces in list and issueAccessToken', async () => {
    const cipher = makeCipher();
    const platformWs = 'ws_platform';
    const managedWs = 'ws_managed_user';
    const byoWs = 'ws_byo_user';
    const connId = '00000000-0000-0000-0000-000000000099';
    const { connectionAad } = await import('./crypto.js');
    const enc = cipher.encrypt('plat-refresh', connectionAad(platformWs, 'reddit', connId));
    const rows = [
      {
        id: connId,
        workspace_id: platformWs,
        provider: 'reddit' as const,
        status: 'connected' as const,
        connected_by: '00000000-0000-0000-0000-000000000001',
        provider_account_id: 'a2_juuvnnakagys',
        provider_account_name: 'SmallSeed Reddit',
        available_accounts: [{ id: 'a2_juuvnnakagys', name: 'SmallSeed Reddit' }],
        scopes: ['adsread', 'adsedit'],
        refresh_token_enc: enc,
        key_id: cipher.keyId,
        last_error_code: null,
        connected_at: new Date('2026-12-01T00:00:00Z'),
      },
    ];

    vi.doMock('../db/client.js', () => ({
      pool: {
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes('SELECT * FROM platform_connections WHERE workspace_id = $1 AND provider = $2')) {
            const match = rows.find((r) => r.workspace_id === params[0] && r.provider === params[1]);
            return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
          }
          if (sql.includes('SELECT * FROM platform_connections WHERE workspace_id = $1')) {
            const matched = rows.filter((r) => r.workspace_id === params[0]);
            return { rows: matched, rowCount: matched.length };
          }
          return { rows: [], rowCount: 0 };
        }),
      },
      transaction: vi.fn(),
    }));

    const { ConnectionsService } = await import('./service.js');
    const adapter = new RedditConnectionAdapter({ clientId: 'r-app', clientSecret: 'r-sec' });
    adapter.refresh = vi.fn().mockResolvedValue({ accessToken: 'plat-access', refreshToken: undefined, expiresInSeconds: 3600, scopes: ['adsread', 'adsedit'] });

    const service = new ConnectionsService({
      workspaceId: 'seedbed',
      multiTenant: true,
      managedWorkspaceId: platformWs,
      isManagedWorkspace: async (ws) => ws === managedWs,
      providers: { reddit: adapter },
      redirectUris: { reddit: 'http://localhost:3300/cb' },
      cipher,
      audit: makeAudit(),
    });

    const list = await service.list('00000000-0000-0000-0000-000000000002', managedWs);
    const redditView = list.find((c) => c.provider === 'reddit');
    expect(redditView).toMatchObject({ status: 'connected', accountId: 'a2_juuvnnakagys', connectedByMe: false });
    expect(redditView?.accounts).toBeUndefined();

    const issued = await service.issueAccessToken({ workspaceId: managedWs, provider: 'reddit', purpose: 'mutate' });
    expect(issued).toMatchObject({ connectionId: connId, accountId: 'a2_juuvnnakagys', accessToken: 'plat-access' });

    await expect(
      service.issueAccessToken({ workspaceId: byoWs, provider: 'reddit', purpose: 'mutate' })
    ).rejects.toMatchObject({ code: 'not_connected' });
  });
});
