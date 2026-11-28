import { describe, expect, it } from 'vitest';
import { assertAnalyticsProductionGuards } from './production-guards.js';

const analytics = (scheduleEnabled: boolean) => ({ scheduleEnabled }) as never;

describe('G1: production refuses to boot without the scheduled reviewer', () => {
  it('throws in production when ANALYTICS_SCHEDULE_ENABLED is off', () => {
    expect(() => assertAnalyticsProductionGuards({ isProduction: true, analytics: analytics(false) })).toThrow(
      /ANALYTICS_SCHEDULE_ENABLED=true is required/
    );
  });

  it('boots in production when the reviewer schedule is on', () => {
    expect(() => assertAnalyticsProductionGuards({ isProduction: true, analytics: analytics(true) })).not.toThrow();
  });

  it('keeps the local off-by-default behaviour outside production', () => {
    expect(() => assertAnalyticsProductionGuards({ isProduction: false, analytics: analytics(false) })).not.toThrow();
  });
});
