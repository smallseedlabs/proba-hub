import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queries: Array<{ sql: string; params: unknown[] }> = [];
const reservations: Array<{ goalId: string; userId: string; workspaceId: string }> = [];

vi.mock('./db/client.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('INSERT INTO goal_reservations')) {
        reservations.push({ goalId: String(params[0]), userId: String(params[1]), workspaceId: String(params[2]) });
        return { rows: [] };
      }
      if (sql.includes('FROM goal_reservations')) {
        const hit = reservations.some((r) => r.goalId === params[0] && r.userId === params[1] && r.workspaceId === params[2]);
        return { rows: hit ? [{ '?column?': 1 }] : [] };
      }
      if (sql.includes('FROM users')) return { rows: [{ id: params[0] }] };
      if (sql.includes('FROM goals')) return { rows: [] };
      return { rows: [] };
    }),
  },
}));

const { tenantWorkspaceId, workspaceAllowedForUser, workspaceIdForUser, DEFAULT_WORKSPACE_ID } = await import('./config.js');
const { reservePendingGoal, authorizeActor } = await import('./services/internal-reads.js');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('tenant isolation invariants', () => {
  beforeEach(() => {
    queries.length = 0;
    reservations.length = 0;
  });
  afterEach(() => {
    delete process.env.HUB_MULTI_TENANT;
  });

  it('multi-tenant: every user gets their own workspace and no two users share one', () => {
    const ids = [A, B, '33333333-3333-4333-8333-333333333333'];
    const spaces = ids.map((id) => tenantWorkspaceId(id, DEFAULT_WORKSPACE_ID, true));
    expect(new Set(spaces).size).toBe(ids.length);
    for (const s of spaces) expect(s).not.toBe(DEFAULT_WORKSPACE_ID);
    expect(spaces[0]).toBe(workspaceIdForUser(A, true));
  });

  it('single-tenant keeps the one shared workspace', () => {
    expect(tenantWorkspaceId(A, DEFAULT_WORKSPACE_ID, false)).toBe(DEFAULT_WORKSPACE_ID);
    expect(tenantWorkspaceId(B, DEFAULT_WORKSPACE_ID, false)).toBe(DEFAULT_WORKSPACE_ID);
  });

  it('a user is only allowed in their own workspace when multi-tenant', () => {
    expect(workspaceAllowedForUser(workspaceIdForUser(A, true), A, true)).toBe(true);
    expect(workspaceAllowedForUser(workspaceIdForUser(A, true), B, true)).toBe(false);
    expect(workspaceAllowedForUser(DEFAULT_WORKSPACE_ID, A, true)).toBe(false);
    expect(workspaceAllowedForUser(DEFAULT_WORKSPACE_ID, A, false)).toBe(true);
  });

  it('reservePendingGoal under multi-tenant is authorized only for the owner in the owner workspace', async () => {
    process.env.HUB_MULTI_TENANT = 'true';
    const goalId = '44444444-4444-4444-8444-444444444444';
    await reservePendingGoal({ goalId, userId: A, workspaceId: tenantWorkspaceId(A) });
    expect(reservations).toEqual([{ goalId, userId: A, workspaceId: `ws_${A}` }]);

    expect(await authorizeActor({ userId: A, workspaceId: `ws_${A}`, goalId })).toEqual({ allowed: true, reason: 'goal_pending' });
    // another tenant cannot use the goal, nor claim the owner's workspace, nor the shared one
    expect((await authorizeActor({ userId: B, workspaceId: `ws_${B}`, goalId })).allowed).toBe(false);
    expect(await authorizeActor({ userId: B, workspaceId: `ws_${A}`, goalId })).toMatchObject({ allowed: false, reason: 'workspace_not_allowed' });
    expect(await authorizeActor({ userId: A, workspaceId: DEFAULT_WORKSPACE_ID, goalId })).toMatchObject({ allowed: false, reason: 'workspace_not_allowed' });
  });

  it('single-tenant authorize still works in the shared workspace only', async () => {
    const goalId = '55555555-5555-4555-8555-555555555555';
    await reservePendingGoal({ goalId, userId: A, workspaceId: tenantWorkspaceId(A) });
    expect(reservations[0]?.workspaceId).toBe(DEFAULT_WORKSPACE_ID);
    expect((await authorizeActor({ userId: A, workspaceId: DEFAULT_WORKSPACE_ID, goalId })).allowed).toBe(true);
    expect((await authorizeActor({ userId: A, workspaceId: `ws_${A}`, goalId })).allowed).toBe(false);
  });
});
