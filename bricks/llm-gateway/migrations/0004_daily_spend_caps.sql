-- llm-gateway 0004 (story 14.6, issue #178): daily caps in money. Every amount is a whole number of micro-units
-- (millionths of the currency the app's modelPrices setting is written in).
--
-- ai_daily_spend_counters: one row per scope and UTC day. scope is 'global' (the whole app) or 'ws:<workspace id>'.
-- spent_micro is what the day's finished calls cost plus the most the calls still running can cost. near_alerted_cap
-- and reached_alerted_cap hold the cap an alert last fired for, so each fires once per scope and day, and again only if
-- the cap was raised (a plan upgrade). A global table: amounts only, never a prompt or output.
CREATE TABLE IF NOT EXISTS ai_daily_spend_counters (
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 200),
  day TEXT NOT NULL CHECK (length(day) = 10),
  spent_micro INTEGER NOT NULL DEFAULT 0 CHECK (typeof(spent_micro) = 'integer' AND spent_micro >= 0),
  near_alerted_cap INTEGER,
  reached_alerted_cap INTEGER,
  PRIMARY KEY (scope, day)
);

-- ai_spend_reservations: one row per model call that is running, written in the same batch that adds its maximum to the
-- counters, and deleted in the batch that settles it. That makes a settlement happen once. A row left behind is a call
-- that was cut off: its maximum stays counted for its day. Rows older than the previous day are deleted by the
-- workspace's next call.
CREATE TABLE IF NOT EXISTS ai_spend_reservations (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  workspace_id TEXT NOT NULL,
  day TEXT NOT NULL CHECK (length(day) = 10),
  reserved_micro INTEGER NOT NULL CHECK (typeof(reserved_micro) = 'integer' AND reserved_micro >= 0)
);

CREATE INDEX IF NOT EXISTS ai_spend_reservations_workspace_idx ON ai_spend_reservations(workspace_id, day);

-- The call's estimated cost for the app's owner; NULL when its model has no price (and on every older row).
ALTER TABLE ai_generation_logs ADD COLUMN cost_micro INTEGER CHECK (cost_micro IS NULL OR cost_micro >= 0);
