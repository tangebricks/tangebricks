-- subscription-plans 0004 (story 14.11): past-due plans and dunning emails. Adds only; an existing row keeps NULLs and
-- behaves as before.
-- provider_subscription_id: the linked provider subscription that manages this row; NULL for a free or one-off plan.
-- grace_ends_at: when access ends if nothing more is paid (paid through plus the grace period); NULL: at the period end.
-- past_due_since: the provider's time of the first failed charge for the unpaid period.
-- base_*: a plan paid once that is still running underneath the linked one, which the row goes back to; NULL when there is none.
ALTER TABLE sub_subscriptions ADD COLUMN provider_subscription_id TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN grace_ends_at TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN past_due_since TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN base_plan_id TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN base_period_end TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN base_cancel_at_period_end INTEGER;

-- What is known about one provider subscription. The workspace's plan row is worked out from these facts, of all its links.
-- paid_through moves back only with the first payment on changed terms; canceled_at is the earliest time the provider gave.
-- plan_id, amount_minor and currency are the terms the next payment must match; paid_plan_id is what paid_through was paid for.
-- access_ends_at: when a plan paid through that period ends (with the grace period, or without once canceled).
-- failed_period: the end of the latest unpaid period a charge failed for; failed_since: the first failure after paid_through.
-- stopped_period: the paid_through a member canceled here, at stopped_at (stopped_now = 1: at once). A new payment clears all
-- three; one that was made before stopped_at and arrives after it is covered by the cancel.
-- revision guards each change: a writer that read an older revision changes nothing and reads again.
CREATE TABLE IF NOT EXISTS sub_provider_links (
  provider_subscription_id TEXT PRIMARY KEY CHECK (length(provider_subscription_id) BETWEEN 1 AND 128),
  workspace_id TEXT NOT NULL,
  customer_id TEXT NOT NULL CHECK (length(customer_id) BETWEEN 1 AND 128),
  plan_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  paid_plan_id TEXT,
  paid_through TEXT,
  access_ends_at TEXT,
  canceled_at TEXT,
  failed_period TEXT,
  failed_since TEXT,
  stopped_period TEXT,
  stopped_at TEXT,
  stopped_now INTEGER NOT NULL DEFAULT 0 CHECK (stopped_now IN (0, 1)),
  dunning_next_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sub_provider_links_workspace_idx ON sub_provider_links(workspace_id, paid_through);
CREATE INDEX IF NOT EXISTS sub_provider_links_customer_idx ON sub_provider_links(customer_id);
CREATE INDEX IF NOT EXISTS sub_provider_links_dunning_idx ON sub_provider_links(dunning_next_at);

-- Every provider event acted on, once by its id. outcome 'refused:<field>' is a payment that was received and not applied,
-- because that field is not the linked one, and 'settled:<field>' one the app's owner has dealt with; amount_minor and
-- currency are what the provider said was paid. period_start and period_end: the period the event is about.
CREATE TABLE IF NOT EXISTS sub_provider_events (
  event_id TEXT PRIMARY KEY CHECK (length(event_id) BETWEEN 1 AND 255),
  workspace_id TEXT NOT NULL,
  provider_subscription_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('paid', 'payment_failed', 'canceled')),
  outcome TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  amount_minor INTEGER,
  currency TEXT,
  apply_token TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sub_provider_events_workspace_idx ON sub_provider_events(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS sub_provider_events_subscription_idx ON sub_provider_events(provider_subscription_id, type, period_end);
CREATE INDEX IF NOT EXISTS sub_provider_events_refused_idx ON sub_provider_events(occurred_at) WHERE outcome LIKE 'refused:%';

-- Signed events for a subscription that is not linked yet: applied when it is, dropped after seven days, and never more
-- than a fixed number of rows (src/pending-events.ts). No workspace is known for them.
CREATE TABLE IF NOT EXISTS sub_pending_provider_events (
  event_id TEXT PRIMARY KEY CHECK (length(event_id) BETWEEN 1 AND 255),
  provider_subscription_id TEXT NOT NULL,
  event_json TEXT NOT NULL CHECK (length(event_json) <= 2000),
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sub_pending_provider_events_subscription_idx ON sub_pending_provider_events(provider_subscription_id);
CREATE INDEX IF NOT EXISTS sub_pending_provider_events_received_idx ON sub_pending_provider_events(received_at);

-- One row per dunning step and recipient, written before the send. No address is stored.
CREATE TABLE IF NOT EXISTS sub_dunning_emails (
  workspace_id TEXT NOT NULL,
  provider_subscription_id TEXT NOT NULL,
  unpaid_from TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('payment_failed', 'reminder', 'final_notice', 'plan_ended')),
  user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'sent', 'failed', 'unknown')),
  attempts INTEGER NOT NULL DEFAULT 1,
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, provider_subscription_id, unpaid_from, step, user_id)
);
