-- Multi-platform one-click: one click on a plan card mints one grant row per plan cell (platform),
-- each bound to that cell's exact daily/lifetime/currency/URL. A grant still approves at most ONE
-- matching create and activates only the campaign that create made.
ALTER TABLE launch_grants ADD COLUMN IF NOT EXISTS cell_index SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE launch_grants DROP CONSTRAINT IF EXISTS launch_grants_plan_ask_unique;
ALTER TABLE launch_grants ADD CONSTRAINT launch_grants_plan_ask_cell_unique UNIQUE (plan_ask_id, cell_index);
