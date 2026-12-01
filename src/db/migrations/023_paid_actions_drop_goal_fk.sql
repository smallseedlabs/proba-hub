-- Allow paid_actions to be persisted for pre-allocated goalIds (goal_reservations)
-- before the goals row is committed at the end of create_goal.
ALTER TABLE paid_actions DROP CONSTRAINT IF EXISTS paid_actions_goal_id_fkey;
