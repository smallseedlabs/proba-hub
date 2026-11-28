-- Staged rollout: a one-click grant for a later-stage cell is held ('deferred') until an
-- approved expansion releases it to 'pending'; only then can it approve its matching create.
ALTER TABLE launch_grants DROP CONSTRAINT IF EXISTS launch_grants_status_chk;
ALTER TABLE launch_grants ADD CONSTRAINT launch_grants_status_chk
  CHECK (status IN ('pending', 'deferred', 'claimed', 'activating', 'used', 'failed', 'expired'));

-- One expansion request per goal and platform (staged rollout); the create itself is approved separately.
CREATE TABLE IF NOT EXISTS goal_expansions (
  goal_id UUID NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  platform VARCHAR(32) NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (goal_id, platform)
);
