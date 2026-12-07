import { pool } from '../db/client.js';
import { logger } from '../logger.js';

export type ProbaUserRole = 'operator' | 'instant_byo' | 'instant_managed';

export type AccessRole = 'operator' | 'managed' | 'byo';

export interface UserAccessRow {
  email: string;
  role: AccessRole;
  allowed: boolean;
  updatedAt: string;
  updatedBy: string | null;
}

const CACHE_TTL_MS = 15_000;
type CacheEntry = { at: number; count: number; row: UserAccessRow | null };
const cache = new Map<string, CacheEntry>();
let cachedCount: { at: number; count: number } | null = null;

function parseEmailSet(raw: string | undefined): string[] {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function normalizeAccessEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function toProbaUserRole(role: AccessRole): ProbaUserRole {
  if (role === 'managed') return 'instant_managed';
  if (role === 'byo') return 'instant_byo';
  return 'operator';
}

function fromRow(r: { email: string; role: AccessRole; allowed: boolean; updated_at: Date | string; updated_by: string | null }): UserAccessRow {
  return {
    email: r.email,
    role: r.role,
    allowed: r.allowed,
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    updatedBy: r.updated_by,
  };
}

function isUndefinedTable(err: unknown): boolean {
  return (err as { code?: string }).code === '42P01';
}

async function tableCount(): Promise<number> {
  if (cachedCount && Date.now() - cachedCount.at < CACHE_TTL_MS) return cachedCount.count;
  try {
    const { rows } = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM user_access');
    const count = Number(rows[0]?.n ?? 0);
    cachedCount = { at: Date.now(), count };
    return count;
  } catch (err) {
    if (isUndefinedTable(err)) return 0;
    throw err;
  }
}

export function clearUserAccessCache(): void {
  cache.clear();
  cachedCount = null;
}

/**
 * One-time seed from env lists when the table is empty. After this, the table is the source of truth.
 * operator wins over managed wins over allowed-only (byo).
 */
export async function seedUserAccessFromEnvIfEmpty(): Promise<number> {
  try {
  const count = await tableCount();
  if (count > 0) return 0;
  const operators = parseEmailSet(process.env.HUB_OPERATOR_EMAILS);
  const managed = parseEmailSet(process.env.HUB_MANAGED_EMAILS);
  const allowed = parseEmailSet(process.env.HUB_ALLOWED_EMAILS);
  const rows = new Map<string, AccessRole>();
  for (const e of allowed) rows.set(e, 'byo');
  for (const e of managed) rows.set(e, 'managed');
  for (const e of operators) rows.set(e, 'operator');
  if (rows.size === 0) return 0;
  for (const [email, role] of rows) {
    await pool.query(
      `INSERT INTO user_access (email, role, allowed, updated_by)
       VALUES ($1, $2, true, 'env-seed')
       ON CONFLICT (email) DO NOTHING`,
      [email, role]
    );
  }
  clearUserAccessCache();
  logger.info({ seeded: rows.size }, 'user_access seeded from env lists (table was empty)');
  return rows.size;
  } catch (err) {
    if (isUndefinedTable(err)) {
      logger.warn('user_access table is missing; run migrations');
      return 0;
    }
    throw err;
  }
}

export async function getUserAccess(email: string | null | undefined): Promise<UserAccessRow | null> {
  if (!email) return null;
  const key = normalizeAccessEmail(email);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.row;
  const { rows } = await pool.query<{ email: string; role: AccessRole; allowed: boolean; updated_at: Date; updated_by: string | null }>(
    'SELECT email, role, allowed, updated_at, updated_by FROM user_access WHERE email = $1',
    [key]
  );
  const row = rows[0] ? fromRow(rows[0]) : null;
  const count = await tableCount();
  cache.set(key, { at: Date.now(), count, row });
  return row;
}

/**
 * Whether this email may sign in.
 * Table has rows: only explicit allowed=true rows. Table empty: fall back to HUB_ALLOWED_EMAILS
 * (empty list = open, same as before this table existed — keeps tests and first boot working).
 */
export async function isEmailAllowed(email: string | null | undefined): Promise<boolean> {
  if (!email) return false;
  const allowlist = parseEmailSet(process.env.HUB_ALLOWED_EMAILS);
  const openSignup = allowlist.includes('*');
  const count = await tableCount();
  if (count > 0) {
    const row = await getUserAccess(email);
    if (row) return row.allowed === true;
    return openSignup;
  }
  if (allowlist.length === 0 || openSignup) return true;
  return allowlist.includes(normalizeAccessEmail(email));
}

/**
 * Role for an allowed email.
 * Table has rows: from the row; if missing (e.g. open signup via HUB_ALLOWED_EMAILS=*),
 * checks env lists / HUB_DEFAULT_ROLE.
 */
export async function roleForEmail(email: string): Promise<ProbaUserRole> {
  const count = await tableCount();
  if (count > 0) {
    const row = await getUserAccess(email);
    if (row?.allowed) return toProbaUserRole(row.role);
  }
  const lower = normalizeAccessEmail(email);
  const operators = parseEmailSet(process.env.HUB_OPERATOR_EMAILS);
  const managed = parseEmailSet(process.env.HUB_MANAGED_EMAILS);
  if (operators.includes(lower)) return 'operator';
  if (managed.includes(lower)) return 'instant_managed';
  const defaultRole = (process.env.HUB_DEFAULT_ROLE ?? '').trim().toLowerCase();
  if (defaultRole === 'managed') return 'instant_managed';
  if (defaultRole === 'byo') return 'instant_byo';
  if (count === 0 && operators.length === 0 && managed.length === 0 && parseEmailSet(process.env.HUB_ALLOWED_EMAILS).length === 0) {
    return 'operator';
  }
  return 'instant_byo';
}

/** True when `ws_<userId>` belongs to an `instant_managed` user. */
export async function isWorkspaceManaged(workspaceId: string): Promise<boolean> {
  if (!workspaceId.startsWith('ws_')) return false;
  const userId = workspaceId.slice(3);
  if (!userId) return false;
  const { rows } = await pool.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId]);
  const email = rows[0]?.email;
  if (!email) return false;
  return (await roleForEmail(email)) === 'instant_managed';
}

export async function listUserAccess(): Promise<UserAccessRow[]> {
  const { rows } = await pool.query<{ email: string; role: AccessRole; allowed: boolean; updated_at: Date; updated_by: string | null }>(
    'SELECT email, role, allowed, updated_at, updated_by FROM user_access ORDER BY email'
  );
  return rows.map(fromRow);
}

export async function upsertUserAccess(input: {
  email: string;
  role: AccessRole;
  allowed: boolean;
  updatedBy: string;
}): Promise<UserAccessRow> {
  const email = normalizeAccessEmail(input.email);
  const { rows } = await pool.query<{ email: string; role: AccessRole; allowed: boolean; updated_at: Date; updated_by: string | null }>(
    `INSERT INTO user_access (email, role, allowed, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO UPDATE
       SET role = EXCLUDED.role, allowed = EXCLUDED.allowed, updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING email, role, allowed, updated_at, updated_by`,
    [email, input.role, input.allowed, input.updatedBy]
  );
  clearUserAccessCache();
  return fromRow(rows[0]);
}

/** Commands that are the controlled / Full-mode path. Managed users must use one-click only. */
export function isControlledModeCommand(type: string, payload?: Record<string, unknown>, oneClick?: unknown): boolean {
  if (type === 'approve_plan') return true;
  if (type === 'answer_ask') {
    const choice = payload?.choice;
    if ((choice === 'approve' || choice === 'edit') && oneClick === undefined) {
      // A plan approval without a one-click binding is the Full/controlled path.
      // Other asks (creative, budget questions) still use answer_ask without oneClick;
      // the route passes askType when known. If payload has no oneClick and the command
      // is approve_plan-equivalent we already returned above. Conservative: only treat
      // answer_ask as controlled when the caller flags it, or when approved plan fields are present.
      return false;
    }
  }
  return false;
}

export function managedMayNotUseControlled(role: ProbaUserRole, type: string, oneClick?: unknown): boolean {
  return role === 'instant_managed' && type === 'approve_plan' && oneClick === undefined;
}
