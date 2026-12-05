import { normalizeCreateBudget, spendCapsFromGoalBudget } from '../services/goal-budget.js';
import { config, type BrainProviderKind } from '../config.js';
import { loadAssertionPrivateKey } from '../auth/assertions/private-key.js';
import { createAssertionMinter } from '../auth/assertions/mint.js';
import { createGatewayTokenMinter } from '../auth/gateway-token.js';
import { getAudit } from '../audit/service.js';
import { pool } from '../db/client.js';
import { logger } from '../logger.js';
import type { BrainPort } from '../types.js';
import { MockBrain } from './mock-brain.js';
import { DeepSeekBrain } from './deepseek-brain.js';
import { GatewayBrain } from './gateway-brain.js';
import { createGatewayClient } from './http-gateway-client.js';
import { PostgresGatewayRunStore } from './postgres-gateway-run-store.js';
import { assertGatewayGuards } from './context-bridge-guards.js';

export interface CreateBrainOptions {
  /** Defaults to config.brain.provider (BRAIN_PROVIDER). */
  provider?: BrainProviderKind;
  /** Scripted scenario, used by the `mock` provider. Defaults to config.brain.scenario. */
  scenario?: string;
  /** Called after a deliverable campaign is persisted to analytics_campaigns. */
  onDeliverableCampaignCreated?: (info: {
    userId: string;
    goalId: string;
    threadId: string;
    probaCampaignId: string;
    platform: string;
  }) => Promise<void>;
}

/** The brain behind the BrainPort for the configured provider. `mock` is the default. */
export function createBrain(options: CreateBrainOptions = {}): BrainPort {
  const provider = options.provider ?? config.brain.provider;
  switch (provider) {
    case 'deepseek':
      return new DeepSeekBrain({ ...config.brain.deepseek, limits: config.brain.limits });
    case 'mock':
      return new MockBrain(options.scenario ?? config.brain.scenario);
    default:
      throw new Error(`Unknown brain provider: ${String(provider)}`);
  }
}

export interface GatewayRuntime {
  client: ReturnType<typeof createGatewayClient>;
  serviceTokens: ReturnType<typeof createGatewayTokenMinter>;
  assertions: ReturnType<typeof createAssertionMinter> | null;
}

/** Gateway client + Hub service-token and act-as minters. Null when the gateway is disabled. */
export async function createGatewayRuntime(): Promise<GatewayRuntime | null> {
  assertGatewayGuards();
  if (!config.gateway.enabled) return null;
  if (!config.gateway.servicePrivateKeyFile) {
    throw new Error('HUB_GATEWAY_PRIVATE_KEY_FILE is required when GATEWAY_URL is enabled');
  }
  const signingKey = await loadAssertionPrivateKey(config.gateway.servicePrivateKeyFile, {
    envName: 'HUB_GATEWAY_PRIVATE_KEY_FILE',
    kid: config.gateway.serviceKeyId,
    nodeEnv: config.env,
  });
  let assertions = null;
  if (config.contextBridge.assertionPrivateKeyFile && config.contextBridge.assertionKeyId) {
    const assertionKey = await loadAssertionPrivateKey(config.contextBridge.assertionPrivateKeyFile, {
      envName: 'HUB_ASSERTION_PRIVATE_KEY_FILE',
      kid: config.contextBridge.assertionKeyId,
      nodeEnv: config.env,
    });
    assertions = createAssertionMinter({ signingKey: assertionKey });
  }
  return {
    client: createGatewayClient({ baseUrl: config.gateway.url, timeoutMs: config.gateway.timeoutMs }),
    serviceTokens: createGatewayTokenMinter({ signingKey }),
    assertions,
  };
}

/**
 * Runtime brain: gateway when GATEWAY_URL is enabled, otherwise mock/deepseek.
 * Gateway excludes DeepSeek/mock so there is no double model dispatch.
 */
export async function createRuntimeBrain(options: CreateBrainOptions = {}): Promise<BrainPort> {
  const runtime = await createGatewayRuntime();
  if (!runtime) return createBrain(options);
  return new GatewayBrain({
    client: runtime.client,
    serviceTokens: runtime.serviceTokens,
    assertions: runtime.assertions,
    workspaceId: config.audit.workspaceId,
    tokenTtlSeconds: config.gateway.tokenTtlSeconds,
    store: new PostgresGatewayRunStore(),
    audit: getAudit(),
    budget: {
      maxCompletionTokens: config.brain.limits.maxOutputTokens,
    },
    getConnectedPlatforms: async (workspaceId) => {
      const { rows } = await pool.query<{ provider: string }>(
        `SELECT DISTINCT provider FROM platform_connections WHERE workspace_id = $1::varchar AND status = 'connected' ORDER BY provider`,
        [workspaceId]
      );
      return rows.map((r) => r.provider);
    },
    getGoalSpendCaps: async (goalId, userId) => {
      const { rows } = await pool.query<{ budget: { daily?: number; total?: number; currency?: string } | null }>(
        `SELECT budget FROM goals WHERE id = $1 AND user_id = $2`,
        [goalId, userId]
      );
      const raw = rows[0]?.budget ?? null;
      const normalized = normalizeCreateBudget(raw);
      return normalized
        ? spendCapsFromGoalBudget(normalized, { totalOnly: typeof raw?.total === 'number' && raw.total > 0 })
        : null;
    },
    onCampaignCreated: async ({ workspaceId, userId, goalId, threadId, outcome }) => {
      const probaCampaignId = typeof outcome.probaCampaignId === 'string' ? outcome.probaCampaignId : undefined;
      if (!probaCampaignId || !goalId || !threadId) return;
      const campaignName = typeof outcome.name === 'string' && outcome.name.trim() ? outcome.name.trim().slice(0, 256) : null;
      const platform = typeof outcome.platform === 'string' ? outcome.platform : 'reddit';
      const accountId = typeof outcome.providerAccountId === 'string' ? outcome.providerAccountId : null;
      const providerCampaignId = typeof outcome.providerCampaignId === 'string' ? outcome.providerCampaignId : null;
      const dailyBudget = typeof outcome.dailyBudget === 'number' && outcome.dailyBudget > 0 ? outcome.dailyBudget : null;
      const currency =
        typeof outcome.currency === 'string' && outcome.currency.length === 3 ? outcome.currency.toUpperCase() : null;
      await pool.query(
        `INSERT INTO analytics_campaigns
           (workspace_id, user_id, proba_campaign_id, campaign_name, goal_id, thread_id, platform, account_id,
            provider_campaign_id, current_daily_budget, currency, rules)
         VALUES (
           $1::text,$2,$3,$4,$5,$6,$7::varchar,
           COALESCE($8::varchar, (SELECT provider_account_id FROM platform_connections WHERE workspace_id = $1::text AND provider = $7::varchar LIMIT 1)),
           $9,$10,$11,'{}'::jsonb
         )
         ON CONFLICT (workspace_id, user_id, proba_campaign_id) DO UPDATE SET
           campaign_name = COALESCE(EXCLUDED.campaign_name, analytics_campaigns.campaign_name),
           account_id = COALESCE(EXCLUDED.account_id, analytics_campaigns.account_id),
           provider_campaign_id = COALESCE(EXCLUDED.provider_campaign_id, analytics_campaigns.provider_campaign_id),
           current_daily_budget = COALESCE(EXCLUDED.current_daily_budget, analytics_campaigns.current_daily_budget),
           currency = COALESCE(EXCLUDED.currency, analytics_campaigns.currency),
           updated_at = NOW()`,
        [workspaceId, userId, probaCampaignId, campaignName, goalId, threadId, platform, accountId, providerCampaignId, dailyBudget, currency]
      );
      if (outcome.deliverableAd === true && providerCampaignId && options.onDeliverableCampaignCreated) {
        await options.onDeliverableCampaignCreated({ userId, goalId, threadId, probaCampaignId, platform }).catch((err) => {
          logger.warn({ err, goalId, probaCampaignId, platform }, 'auto-activation after campaign creation failed');
        });
      }
    },
  });
}
