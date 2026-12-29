-- subscription-plans 0004 (story 14.11): past-due plans and dunning emails. Adds only; an existing row keeps NULLs and
-- behaves as before.
-- provider_subscription_id: the linked provider subscription that manages this row; NULL for a free or one-off plan.
-- grace_ends_at: when access ends if nothing more is paid (paid through plus the grace period); NULL: at the period end.
-- past_due_since: the provider's time of the first failed charge for the unpaid period.
ALTER TABLE sub_subscriptions ADD COLUMN provider_subscription_id TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN grace_ends_at TEXT;
ALTER TABLE sub_subscriptions ADD COLUMN past_due_since TEXT;

-- What a provider said about one subscription. paid_through only moves forward; canceled_at is set once.
-- access_ends_at: when a plan paid through that period ends (with the grace period, or without once canceled).
-- revision guards each change: a writer that read an older revision changes nothing and reads again.
CREATE TABLE IF NOT EXISTS sub_provider_links (
  provider_subscription_id TEXT PRIMARY KEY CHECK (length(provider_subscription_id) BETWEEN 1 AND 128),
  workspace_id TEXT NOT NULL,
  customer_id TEXT NOT NULL CHECK (length(customer_id) BETWEEN 1 AND 128),
  plan_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  paid_through TEXT,
  access_ends_at TEXT,
  canceled_at TEXT,
  last_failed_at TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  lapsed_period TEXT,
  dunning_next_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sub_provider_links_workspace_idx ON sub_provider_links(workspace_id, paid_through);
CREATE INDEX IF NOT EXISTS sub_provider_links_customer_idx ON sub_provider_links(customer_id);
CREATE INDEX IF NOT EXISTS sub_provider_links_dunning_idx ON sub_provider_links(dunning_next_at);

-- Every provider event acted on, once by its id. outcome 'refused:<field>' is a payment that was received and not applied,
-- because that field is not the linked one; amount_minor and currency are what the provider said was paid.
CREATE TABLE IF NOT EXISTS sub_provider_events (
  event_id TEXT PRIMARY KEY CHECK (length(event_id) BETWEEN 1 AND 255),
  workspace_id TEXT NOT NULL,
  provider_subscription_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('paid', 'payment_failed', 'canceled')),
  outcome TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  amount_minor INTEGER,
  currency TEXT,
  apply_token TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sub_provider_events_workspace_idx ON sub_provider_events(workspace_id, created_at);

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
