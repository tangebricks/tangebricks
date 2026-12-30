import type { D1Like, D1Statement } from "@tangebricks/sdk";

// Story 16.7: the part of Studio's schema step (`ensureStudioD1Schema`) about sign-up controls. Three new tables, so a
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
];
