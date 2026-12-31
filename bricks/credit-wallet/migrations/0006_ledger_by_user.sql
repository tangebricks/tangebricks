-- credit-wallet 0006 (story 14.47): a person's own ledger entries, newest first, without reading the whole workspace's.
CREATE INDEX IF NOT EXISTS credit_ledger_user_idx ON credit_ledger(workspace_id, user_id);
