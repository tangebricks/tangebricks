import type { D1Like, D1Statement } from "@tangebricks/sdk";

// Story 14.45: the part of Studio's schema step (`ensureStudioD1Schema`) about running and failed deploys. A new table, so a
// database made before this story gets it on the first request. See environment-claim.ts for what a row says.
//
// secret_names_json holds names only, never a value or a hash of one.
export const environmentClaimStatements = (db: D1Like): D1Statement[] => [
  db.prepare(
    "CREATE TABLE IF NOT EXISTS environment_deploy_claims (project_id TEXT NOT NULL, env_name TEXT NOT NULL, account_id TEXT NOT NULL, org_id TEXT NOT NULL, deploy_id TEXT NOT NULL, lease_until TEXT, changed_since TEXT, secret_names_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (project_id, env_name, account_id))",
  ),
];
