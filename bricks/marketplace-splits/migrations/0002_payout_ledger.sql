-- marketplace-splits 0002 (issue #154): vendor balances, a ledger, and idempotency keys.
--
-- Before this migration a vendor's balance was the sum of its 'available' transactions, and a payout marked whole
-- transactions 'paid_out' in separate statements. Parallel payouts could spend one balance twice, and a payout smaller
-- than a transaction used the whole transaction up. Now:
--   * split_balances holds what a vendor can be paid, per currency. CHECK (available_cents >= 0) is the guard: a payout
--     that would overdraw raises, and D1 rolls its whole batch back.
--   * split_ledger has one row per change to a balance. UNIQUE (workspace_id, idempotency_key) makes each change happen
--     once: `release:<transaction id>` for escrow, `payout:<caller's key>` for a payout, `opening:...` for this migration.
--   * split_transactions.idempotency_key makes recording a split safe to retry. Older rows keep NULL.

CREATE TABLE IF NOT EXISTS split_balances (
  workspace_id TEXT NOT NULL,
  vendor_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  available_cents INTEGER NOT NULL DEFAULT 0 CHECK (available_cents >= 0),
  PRIMARY KEY (workspace_id, vendor_id, currency)
);

CREATE TABLE IF NOT EXISTS split_ledger (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  vendor_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('opening', 'release', 'payout')),
  amount_cents INTEGER NOT NULL CHECK ((type = 'payout') = (amount_cents < 0)),
  balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
  transaction_id TEXT,
  payout_id TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS split_ledger_vendor_idx ON split_ledger(workspace_id, vendor_id, currency, created_at);

ALTER TABLE split_transactions ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS split_tx_idempotency_idx ON split_transactions(workspace_id, idempotency_key);

-- Two columns are renamed so that a Worker still running the old code fails with "no such column" instead of paying from
-- transactions the ledger does not know about. `status` is in every old statement on split_transactions. `payout_method` is
-- in the old payout insert, its last statement: a payout that was half done when this migration ran must not be recorded
-- after the opening balance was counted. The values are kept. 'paid_out' is no longer written: a released
-- transaction stays 'available', and what was paid is in split_payouts.
ALTER TABLE split_transactions RENAME COLUMN status TO escrow_state;
ALTER TABLE split_payouts RENAME COLUMN payout_method TO method;

-- Opening balances: everything ever released to the vendor ('available' and 'paid_out' transactions) less everything
-- paid out. That gives back the part of a transaction a smaller payout used up, and takes off what parallel payouts paid
-- twice. A vendor paid more than was ever released opens at 0; the excess is the difference between its split_payouts and
-- its released transactions, and is not collected from later splits.
INSERT INTO split_balances (workspace_id, vendor_id, currency, available_cents)
SELECT workspace_id, vendor_id, currency, MAX(0, SUM(cents))
FROM (
  SELECT workspace_id, vendor_id, currency, vendor_amount_cents AS cents
  FROM split_transactions WHERE escrow_state IN ('available', 'paid_out')
  UNION ALL
  SELECT workspace_id, vendor_id, currency, -amount_cents AS cents
  FROM split_payouts WHERE status <> 'failed'
)
GROUP BY workspace_id, vendor_id, currency;

INSERT INTO split_ledger (id, workspace_id, vendor_id, currency, type, amount_cents, balance_after_cents, idempotency_key)
SELECT 'sled_' || lower(hex(randomblob(16))), workspace_id, vendor_id, currency, 'opening', available_cents, available_cents,
  'opening:' || currency || ':' || vendor_id
FROM split_balances;
