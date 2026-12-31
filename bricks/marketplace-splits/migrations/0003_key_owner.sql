-- marketplace-splits 0003: an idempotency key answers only the caller who used it.
--
-- `key_owner` is a hash of the workspace, the key and the caller, so the table does not say who the caller was. Splits and
-- payouts recorded before this migration, and those of code that names no caller, keep NULL: anybody's retry of the same
-- request matches them, as before.
ALTER TABLE split_transactions ADD COLUMN key_owner TEXT;
ALTER TABLE split_ledger ADD COLUMN key_owner TEXT;
