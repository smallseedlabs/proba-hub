import { config } from '../config.js';

/**
 * G1: in production the scheduled campaign reviewer must run. It is the hub-side half of the
 * spend watchdog (the ad-domain half runs inside metrics sync), so a production hub with
 * ANALYTICS_SCHEDULE_ENABLED off would let live campaigns run with nobody reviewing them.
 * Local development keeps the off-by-default behaviour.
 */
export function assertAnalyticsProductionGuards(
  cfg: Pick<typeof config, 'isProduction' | 'analytics'> = config
): void {
  if (!cfg.isProduction) return;
  if (!cfg.analytics.scheduleEnabled) {
    throw new Error(
      'ANALYTICS_SCHEDULE_ENABLED=true is required when NODE_ENV=production (the campaign reviewer must run while campaigns can spend)'
    );
  }
}
