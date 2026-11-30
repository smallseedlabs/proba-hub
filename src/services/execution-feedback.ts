import { config } from '../config.js';
import { logger } from '../logger.js';

export interface ExtractedPlatformMinimum {
  minDailyBudget: number;
  currency?: string;
}

/**
 * Extract a numeric budget floor from a provider_refused error message or details payload.
 */
export function extractPlatformMinimum(
  message: string,
  details?: Record<string, unknown>
): ExtractedPlatformMinimum | null {
  const numericKeys = ['minDailyBudget', 'minimumDailyBudget', 'minimum', 'minBudget', 'minimumBudget', 'budgetFloor'];
  for (const key of numericKeys) {
    const raw = details?.[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      const currency = typeof details?.currency === 'string' ? details.currency.toUpperCase() : undefined;
      return { minDailyBudget: raw, ...(currency ? { currency } : {}) };
    }
  }
  const match =
    /(?:min(?:imum)?(?:\s+daily)?(?:\s+budget)?(?:\s+is|\s*:|\s+of)?|at\s+least|floor(?:\s+of)?)\s*([£$€])?\s*(\d+(?:\.\d+)?)/i.exec(
      message
    ) ?? /([£$€])\s*(\d+(?:\.\d+)?)\s*(?:min(?:imum)?|floor)/i.exec(message);
  if (!match) return null;
  const symbol = match[1];
  const amount = Number(match[2]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const currency = symbol === '£' ? 'GBP' : symbol === '$' ? 'USD' : symbol === '€' ? 'EUR' : undefined;
  return { minDailyBudget: amount, ...(currency ? { currency } : {}) };
}

/**
 * Best-effort persistence of learned platform budget constraints to memory-api.
 */
export async function persistPlatformMinimumToMemory(
  input: {
    platform: string;
    minDailyBudget: number;
    currency?: string;
    reason?: string;
  },
  opts: { memoryApiUrl?: string; timeoutMs?: number } = {}
): Promise<boolean> {
  const baseUrl = (opts.memoryApiUrl ?? config.memoryApi.url).trim().replace(/\/+$/, '');
  if (!baseUrl) return false;
  try {
    const res = await fetch(`${baseUrl}/v1/knowledge/platforms`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        platform: input.platform,
        minDailyBudget: input.minDailyBudget,
        ...(input.currency ? { currency: input.currency } : {}),
        source: 'provider_refused',
        ...(input.reason ? { reason: input.reason } : {}),
        updatedAt: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? config.memoryApi.timeoutMs),
    });
    if (!res.ok) {
      logger.warn({ status: res.status, platform: input.platform }, 'memory-api PUT /v1/knowledge/platforms non-OK');
      return false;
    }
    return true;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : err, platform: input.platform },
      'memory-api PUT /v1/knowledge/platforms failed (best-effort)'
    );
    return false;
  }
}
