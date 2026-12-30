import type { D1Like, D1Statement } from "@tangebricks/sdk";

// Story 16.7: the part of Studio's schema step (`ensureStudioD1Schema`) about sign-up controls. New tables only, so a
// database made before this story gets them on the first request, and nothing it already holds changes.
//
// studio_sign_up_list is the only one with an address in the clear: somebody has to be able to invite it. A row goes when the
// account is made, when an operator removes it, or at `expires_at`. studio_sign_up_codes holds digests only.
export const signUpStatements = (db: D1Like): D1Statement[] => [
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_sign_up_list (email TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('waiting', 'invited')), created_at TEXT NOT NULL, expires_at TEXT NOT NULL)",
  ),
  db.prepare("CREATE INDEX IF NOT EXISTS studio_sign_up_list_state_idx ON studio_sign_up_list(state, created_at)"),
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_sign_up_codes (address_hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL)",
  ),
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_switches (name TEXT PRIMARY KEY CHECK (name IN ('sign_ups', 'deploys')), stopped_at TEXT NOT NULL, stopped_by TEXT NOT NULL)",
  ),
  // Part B (usage-limits.ts): who made what, and what was used today. Written only with PX_STUDIO_LIMITS.
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_limit_uses (kind TEXT NOT NULL, ref TEXT NOT NULL, person TEXT NOT NULL, org TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (kind, ref))",
  ),
  db.prepare("CREATE INDEX IF NOT EXISTS studio_limit_uses_person_idx ON studio_limit_uses(kind, person, at)"),
  // The deploys that run now, whatever their project.
  db.prepare("CREATE INDEX IF NOT EXISTS sandbox_deploys_status_idx ON sandbox_deploys(status, started_at)"),
  db.prepare("CREATE INDEX IF NOT EXISTS studio_limit_uses_at_idx ON studio_limit_uses(kind, at)"),
  // Part C (suspensions.ts). kind 'token': an agent token that the suspended `person` made. address_digest: a keyed digest of
  // a suspended person's address, so an account made again with it stays out.
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_suspensions (kind TEXT NOT NULL CHECK (kind IN ('person', 'organization', 'token')), id TEXT NOT NULL, reason TEXT NOT NULL, suspended_at TEXT NOT NULL, suspended_by TEXT NOT NULL, address_digest TEXT, person TEXT, PRIMARY KEY (kind, id))",
  ),
];
