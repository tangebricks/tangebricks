-- Connection refs are per project: px_connections is keyed by (project_id, ref) instead of ref alone, so two projects
-- can each hold a connection with the same ref. SQLite cannot change a primary key in place, so the table is rebuilt:
-- the new table is created, every row is copied, the old table is dropped and the new one takes its name.
--
-- The table may not exist yet (Studio also creates it lazily, see ensureStudioD1Schema), so the earlier shape is created
-- first when it is missing; the copy then moves zero rows. The column set below is the one canonical shape (also in
-- apps/studio-api/src/blueprint-do.ts and packages/runtime/src/connections.ts).
--
-- Safe to re-run after a partial apply: the new table is kept if it exists and the copy skips rows already copied.

CREATE TABLE IF NOT EXISTS px_connections (
  ref TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  env_name TEXT NOT NULL DEFAULT 'preview',
  workspace_id TEXT NOT NULL DEFAULT 'default',
  app TEXT NOT NULL,
  auth_type TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  scopes_json TEXT NOT NULL DEFAULT '[]',
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  key_hint TEXT NOT NULL DEFAULT '••••',
  status TEXT NOT NULL DEFAULT 'connected',
  expires_at TEXT,
  refresh_lock_until TEXT,
  last_checked_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS px_connections_0010 (
  ref TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT 'default',
  env_name TEXT NOT NULL DEFAULT 'preview',
  workspace_id TEXT NOT NULL DEFAULT 'default',
  app TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'apiKey',
  label TEXT NOT NULL DEFAULT '',
  scopes_json TEXT NOT NULL DEFAULT '[]',
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  key_hint TEXT NOT NULL DEFAULT '••••',
  status TEXT NOT NULL DEFAULT 'connected',
  expires_at INTEGER,
  refresh_lock_until INTEGER,
  last_checked_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, ref)
);

INSERT OR IGNORE INTO px_connections_0010 (
  ref, project_id, env_name, workspace_id, app, auth_type, label, scopes_json, ciphertext_b64, iv_b64, key_hint, status,
  expires_at, refresh_lock_until, last_checked_at, updated_at
)
SELECT
  ref, project_id, env_name, workspace_id, app, auth_type, label, scopes_json, ciphertext_b64, iv_b64, key_hint, status,
  expires_at, refresh_lock_until, last_checked_at, updated_at
FROM px_connections;

DROP TABLE px_connections;

ALTER TABLE px_connections_0010 RENAME TO px_connections;

CREATE INDEX IF NOT EXISTS idx_px_connections_project_app ON px_connections(project_id, app, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_px_connections_project_ref ON px_connections(project_id, ref);
