-- One-click launch grants. A grant is minted only from an explicit spend-approval click
-- (a consumed single-use approval token) on the plan card, bound to the exact amounts the
-- card showed. It may approve at most ONE matching ads.create_campaign ask and activate the
-- campaign that ask created, within those amounts. Never reusable; expires quickly.
CREATE TABLE IF NOT EXISTS launch_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id UUID NOT NULL,
  goal_id UUID REFERENCES goals(id) ON DELETE CASCADE,
  plan_ask_id UUID NOT NULL REFERENCES asks(id) ON DELETE CASCADE,
  binding JSONB NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  create_ask_id UUID,
  proba_campaign_id VARCHAR(128),
  failure_reason VARCHAR(128),
  claimed_at TIMESTAMPTZ,
  auto_answered_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT launch_grants_status_chk CHECK (status IN ('pending', 'claimed', 'activating', 'used', 'failed', 'expired')),
  CONSTRAINT launch_grants_plan_ask_unique UNIQUE (plan_ask_id)
);

CREATE INDEX IF NOT EXISTS idx_launch_grants_thread_status ON launch_grants(thread_id, status);
