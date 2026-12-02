-- Per-email access and role, so operators can change who may sign in and which
-- UI they get without a deploy. Env lists (HUB_ALLOWED_EMAILS, HUB_OPERATOR_EMAILS,
-- HUB_MANAGED_EMAILS) are only a one-time seed when this table is empty.
--
-- role: operator | managed | byo  (Hub maps managed -> instant_managed, byo -> instant_byo)
-- allowed = false refuses sign-in even if a users row already exists.
--
-- To change a role (example):
--   INSERT INTO user_access (email, role, allowed)
--   VALUES ('person@example.com', 'managed', true)
--   ON CONFLICT (email) DO UPDATE
--     SET role = EXCLUDED.role, allowed = EXCLUDED.allowed, updated_at = now(), updated_by = NULL;
--
CREATE TABLE IF NOT EXISTS user_access (
  email      TEXT PRIMARY KEY,
  role       TEXT NOT NULL CHECK (role IN ('operator', 'managed', 'byo')),
  allowed    BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

CREATE INDEX IF NOT EXISTS user_access_allowed_idx ON user_access (allowed);
