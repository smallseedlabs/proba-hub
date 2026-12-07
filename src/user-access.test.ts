import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rows: Array<{ email: string; role: 'operator' | 'managed' | 'byo'; allowed: boolean; updated_at: string; updated_by: string | null }> = [];

vi.mock('./db/client.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const q = sql.replace(/\s+/g, ' ');
      if (q.includes('SELECT count(*)')) return { rows: [{ n: String(rows.length) }] };
      if (q.includes('FROM user_access WHERE email')) {
        const hit = rows.find((r) => r.email === params[0]);
        return { rows: hit ? [hit] : [] };
      }
      if (q.includes('INSERT INTO user_access') && q.includes('ON CONFLICT (email) DO NOTHING')) {
        const email = String(params[0]);
        const role = params[1] as 'operator' | 'managed' | 'byo';
        if (!rows.some((r) => r.email === email)) {
          rows.push({ email, role, allowed: true, updated_at: new Date().toISOString(), updated_by: 'env-seed' });
        }
        return { rows: [] };
      }
      if (q.includes('INSERT INTO user_access') && q.includes('ON CONFLICT (email) DO UPDATE')) {
        const email = String(params[0]);
        const role = params[1] as 'operator' | 'managed' | 'byo';
        const allowed = Boolean(params[2]);
        const updated_by = String(params[3]);
        const existing = rows.find((r) => r.email === email);
        const row = { email, role, allowed, updated_at: new Date().toISOString(), updated_by };
        if (existing) Object.assign(existing, row);
        else rows.push(row);
        return { rows: [row] };
      }
      if (q.includes('FROM user_access ORDER BY email')) {
        return { rows: [...rows].sort((a, b) => a.email.localeCompare(b.email)) };
      }
      return { rows: [] };
    }),
  },
}));

const access = await import('./services/user-access.js');

const OP = 'sangam.sangamdubey@gmail.com';
const MANAGED = 'sangam.sangam009@gmail.com';
const STRANGER = 'nobody@example.com';

describe('user_access (DB-controlled roles)', () => {
  beforeEach(() => {
    rows.length = 0;
    access.clearUserAccessCache();
    delete process.env.HUB_ALLOWED_EMAILS;
    delete process.env.HUB_OPERATOR_EMAILS;
    delete process.env.HUB_MANAGED_EMAILS;
  });
  afterEach(() => {
    delete process.env.HUB_ALLOWED_EMAILS;
    delete process.env.HUB_OPERATOR_EMAILS;
    delete process.env.HUB_MANAGED_EMAILS;
  });

  it('seeds from env only when the table is empty, operator winning over managed', async () => {
    process.env.HUB_ALLOWED_EMAILS = `${OP},${MANAGED}`;
    process.env.HUB_OPERATOR_EMAILS = OP;
    process.env.HUB_MANAGED_EMAILS = MANAGED;
    expect(await access.seedUserAccessFromEnvIfEmpty()).toBe(2);
    expect(await access.roleForEmail(OP)).toBe('operator');
    expect(await access.roleForEmail(MANAGED)).toBe('instant_managed');
    expect(await access.isEmailAllowed(OP)).toBe(true);
    expect(await access.isEmailAllowed(MANAGED)).toBe(true);

    process.env.HUB_OPERATOR_EMAILS = 'other@example.com';
    expect(await access.seedUserAccessFromEnvIfEmpty()).toBe(0);
    expect(await access.roleForEmail(OP)).toBe('operator');
  });

  it('refuses an email that is not on the access list once the table has rows', async () => {
    process.env.HUB_ALLOWED_EMAILS = OP;
    process.env.HUB_OPERATOR_EMAILS = OP;
    await access.seedUserAccessFromEnvIfEmpty();
    expect(await access.isEmailAllowed(STRANGER)).toBe(false);
    expect(await access.isEmailAllowed(MANAGED)).toBe(false);
  });

  it('refuses an email with allowed=false', async () => {
    await access.upsertUserAccess({ email: STRANGER, role: 'byo', allowed: false, updatedBy: OP });
    expect(await access.isEmailAllowed(STRANGER)).toBe(false);
  });

  it('a managed user cannot use the controlled / Full-mode approve_plan API', () => {
    expect(access.managedMayNotUseControlled('instant_managed', 'approve_plan')).toBe(true);
    expect(access.managedMayNotUseControlled('instant_managed', 'answer_ask', { version: 1 })).toBe(false);
    expect(access.managedMayNotUseControlled('operator', 'approve_plan')).toBe(false);
    expect(access.managedMayNotUseControlled('instant_byo', 'approve_plan')).toBe(false);
  });

  it('empty table keeps previous env fallback (tests: open + operator)', async () => {
    expect(await access.isEmailAllowed(STRANGER)).toBe(true);
    expect(await access.roleForEmail(STRANGER)).toBe('operator');
  });

  it('allows open signup via HUB_ALLOWED_EMAILS=* with HUB_DEFAULT_ROLE=managed while honoring explicit blocks', async () => {
    process.env.HUB_ALLOWED_EMAILS = '*';
    process.env.HUB_DEFAULT_ROLE = 'managed';
    await access.upsertUserAccess({ email: OP, role: 'operator', allowed: true, updatedBy: OP });
    await access.upsertUserAccess({ email: 'banned@example.com', role: 'managed', allowed: false, updatedBy: OP });

    expect(await access.isEmailAllowed(STRANGER)).toBe(true);
    expect(await access.roleForEmail(STRANGER)).toBe('instant_managed');
    expect(await access.roleForEmail(OP)).toBe('operator');
    expect(await access.isEmailAllowed('banned@example.com')).toBe(false);

    delete process.env.HUB_DEFAULT_ROLE;
  });
});
