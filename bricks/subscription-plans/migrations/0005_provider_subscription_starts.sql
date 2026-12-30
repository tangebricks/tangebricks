-- subscription-plans 0005 (story 14.12): which of several paid plans came first, and starting a recurring subscription.
-- Adds only; an existing row keeps NULLs, which count as "first".
-- base_since: when the plan held without a link was paid for or assigned: the row's own plan, or the one kept underneath a
-- linked one (base_plan_id).
-- paid_since: the first payment of the run of payments that has kept the subscription paid for without a break.
-- resumed_after: when a cancel made here, which a later payment lifted, had been made: a run never starts before it.
ALTER TABLE sub_subscriptions ADD COLUMN base_since TEXT;
ALTER TABLE sub_provider_links ADD COLUMN paid_since TEXT;
ALTER TABLE sub_provider_links ADD COLUMN resumed_after TEXT;
-- check_at (here and on a start): when the schedule asks the provider about it next; NULL: not at all. On a link it is set
-- when a workspace could not be deleted because of it. It is no fact about the plan, so it does not count as a revision.
ALTER TABLE sub_provider_links ADD COLUMN check_at TEXT;
CREATE INDEX IF NOT EXISTS sub_provider_links_check_idx ON sub_provider_links(check_at) WHERE check_at IS NOT NULL;

-- The customer this app made at the provider for a workspace. One each, for good, so a customer never pays for two workspaces.
CREATE TABLE IF NOT EXISTS sub_provider_customers (
  workspace_id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL UNIQUE CHECK (length(customer_id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL
);

-- One start of a recurring subscription: everything the call to the provider needs, so that a repeat is the same call. The
-- plan, amount and currency are what the subscription is linked with; nothing from the request or the event is.
-- status: 'open' until the provider said that it was completed ('linked'), or that it expired or was refused ('closed').
-- closed_reason: why it is 'closed'. 'expired', 'refused' and 'never_made' are what is known. 'not_known' (the provider has no such
-- page, so the key may be another account's) and 'not_asked' (no test-mode gateway is left) are assumptions, shown to the
-- app's owner until settled ('owner').
-- expires_at: when the provider's page stops taking a payment. user_id is nullable for a user's erasure.
CREATE TABLE IF NOT EXISTS sub_subscription_starts (
  start_id TEXT PRIMARY KEY CHECK (length(start_id) BETWEEN 1 AND 64),
  workspace_id TEXT NOT NULL,
  user_id TEXT,
  plan_id TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  billing_interval TEXT NOT NULL CHECK (billing_interval IN ('month', 'year')),
  customer_id TEXT NOT NULL,
  return_url TEXT NOT NULL,
  provider_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'linked', 'closed')),
  closed_reason TEXT CHECK (closed_reason IN ('expired', 'refused', 'never_made', 'not_known', 'not_asked', 'owner')),
  expires_at TEXT NOT NULL,
  check_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sub_subscription_starts_workspace_idx ON sub_subscription_starts(workspace_id, customer_id);
CREATE INDEX IF NOT EXISTS sub_subscription_starts_check_idx ON sub_subscription_starts(check_at) WHERE status = 'open';
-- One open start at a time for each workspace, whoever asks and however many at once.
CREATE UNIQUE INDEX IF NOT EXISTS sub_subscription_starts_open_idx ON sub_subscription_starts(workspace_id) WHERE status = 'open';
