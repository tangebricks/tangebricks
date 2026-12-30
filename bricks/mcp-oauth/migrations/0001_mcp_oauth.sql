-- mcp-oauth 0001: one row per app a person connected to the app's /mcp in one workspace (a grant).
-- Times are Unix milliseconds. Codes and tokens are stored as SHA-256 hashes only; a grant has at most one live code, one
-- access token and one refresh token, so a refresh stores nothing new. The row goes with the person's account.
CREATE TABLE IF NOT EXISTS mcpo_grants (
  id TEXT PRIMARY KEY CHECK (length(id) = 37),
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  client_hash TEXT NOT NULL CHECK (length(client_hash) = 64),
  client_name TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 128),
  redirect_uri TEXT NOT NULL CHECK (length(redirect_uri) <= 512),
  scope TEXT NOT NULL CHECK (scope IN ('read', 'read write')),
  role_cap TEXT NOT NULL CHECK (role_cap IN ('member', 'admin')),
  resource TEXT NOT NULL,
  security_stamp TEXT NOT NULL CHECK (length(security_stamp) = 64),
  code_challenge TEXT NOT NULL CHECK (length(code_challenge) = 43),
  code_hash TEXT UNIQUE,
  code_expires_at INTEGER NOT NULL,
  access_hash TEXT UNIQUE,
  access_expires_at INTEGER,
  refresh_hash TEXT UNIQUE,
  refresh_expires_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS mcpo_grants_user_idx ON mcpo_grants(user_id, session_id);
CREATE INDEX IF NOT EXISTS mcpo_grants_workspace_idx ON mcpo_grants(workspace_id);
