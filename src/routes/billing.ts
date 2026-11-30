import type { FastifyInstance } from 'fastify';
import { config, isMultiTenantEnabled, workspaceIdForUser } from '../config.js';
import { pool } from '../db/client.js';

export interface BillingRoutesOptions {
  workspaceId?: string;
}

export interface BillingSummaryResponse {
  workspaceId: string;
  plan: 'managed_growth';
  currency: string;
  monthlySpendCap: number;
  dailySpendCap: number;
  usedMonthlySpend: number;
}

function envPositiveOrFallback(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function extractSpendFromSummary(summary: unknown): number {
  if (!summary || typeof summary !== 'object') return 0;
  const metrics = (summary as { metrics?: unknown }).metrics;
  if (Array.isArray(metrics)) {
    return metrics.reduce((sum, row) => {
      const spend = row && typeof row === 'object' ? Number((row as { spend?: unknown }).spend) : 0;
      return sum + (Number.isFinite(spend) && spend > 0 ? spend : 0);
    }, 0);
  }
  if (metrics && typeof metrics === 'object') {
    const spend = Number((metrics as { spend?: unknown }).spend);
    return Number.isFinite(spend) && spend > 0 ? spend : 0;
  }
  return 0;
}

export async function billingRoutes(fastify: FastifyInstance, options: BillingRoutesOptions = {}) {
  const defaultWorkspaceId = options.workspaceId ?? config.audit.workspaceId;

  fastify.get<{ Reply: BillingSummaryResponse }>(
    '/billing/summary',
    { onRequest: [fastify.authenticate] },
    async (request) => {
      const userId = request.user!.id;
      const multiTenant = isMultiTenantEnabled();
      const workspaceId = multiTenant ? workspaceIdForUser(userId) : defaultWorkspaceId;

      const monthlySpendCap = envPositiveOrFallback('HUB_MONTHLY_SPEND_CAP', config.billing.monthlySpendCap);
      const dailySpendCap = envPositiveOrFallback('HUB_DAILY_SPEND_CAP', config.billing.dailySpendCap);
      let currency = (process.env.HUB_BILLING_CURRENCY || config.billing.currency).trim().toUpperCase() || 'USD';

      let usedMonthlySpend = 0;

      const campaignCurrency = await pool
        .query<{ currency: string | null }>(
          `SELECT currency FROM analytics_campaigns
            WHERE user_id = $1 AND currency IS NOT NULL
            ORDER BY updated_at DESC
            LIMIT 1`,
          [userId]
        )
        .catch(() => ({ rows: [] as Array<{ currency: string | null }> }));

      if (campaignCurrency.rows[0]?.currency) {
        currency = campaignCurrency.rows[0].currency.trim().toUpperCase();
      }

      const reviews = await pool
        .query<{ summary: unknown }>(
          `SELECT DISTINCT ON (proba_campaign_id) summary
             FROM analytics_reviews
            WHERE user_id = $1
              AND created_at >= date_trunc('month', NOW())
              AND summary IS NOT NULL
            ORDER BY proba_campaign_id, created_at DESC`,
          [userId]
        )
        .catch(() => ({ rows: [] as Array<{ summary: unknown }> }));

      for (const row of reviews.rows) {
        usedMonthlySpend += extractSpendFromSummary(row.summary);
      }

      if (usedMonthlySpend === 0) {
        const variants = await pool
          .query<{ spend: string | number | null }>(
            `SELECT COALESCE(SUM((metrics_json->>'spend')::numeric), 0) AS spend
               FROM goal_creative_variants
              WHERE user_id = $1
                AND created_at >= date_trunc('month', NOW())`,
            [userId]
          )
          .catch(() => ({ rows: [] as Array<{ spend: string | number | null }> }));

        const variantSpend = Number(variants.rows[0]?.spend ?? 0);
        if (Number.isFinite(variantSpend) && variantSpend > 0) {
          usedMonthlySpend = variantSpend;
        }
      }

      return {
        workspaceId,
        plan: 'managed_growth',
        currency,
        monthlySpendCap,
        dailySpendCap,
        usedMonthlySpend: Math.round(usedMonthlySpend * 100) / 100,
      };
    }
  );
}
