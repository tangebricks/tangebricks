import type { D1Like, D1Statement } from "@tangebricks/sdk";

// Story 16.8: every place where Studio keeps something about a person, an organization or a project, and what becomes of it
// when that is deleted. test/stored-data.test.ts compares this list with the real database and with wrangler.jsonc, so a new
// table or Durable Object fails there until somebody decides about it here.

export interface StoredTable {
  /** What it holds, in words for people. */
  holds: string;
  /** The columns that say whose row it is. A row of something deleted is refused by a trigger, whoever writes it. */
  org?: string;
  project?: string;
  person?: string;
  /**
   * When an organization is deleted. "now": in the batch that ends access to it. "purge": right after, with the state of each
   * project (project-purge.ts). "kept": it stays, for the reason in `why`. "none": it holds nothing of an organization.
   */
  orgDelete: "now" | "purge" | "kept" | "none";
  /** Made on first use by its own feature, not by the schema step: no trigger. A deploy writes its steps first, and is refused there. */
  madeLater?: true;
  /** Why rows stay, or why the list has nothing to delete there. */
  why?: string;
}

const ofProject = (holds: string, org = false, project = "project_id"): StoredTable => ({
  holds,
  project,
  ...(org ? { org: "org_id" } : {}),
  orgDelete: "purge",
});
const ofOrg = (holds: string, more: Partial<StoredTable> = {}): StoredTable => ({ holds, org: "org_id", orgDelete: "now", ...more });
const notOfOrg = (holds: string, why: string, more: Partial<StoredTable> = {}): StoredTable => ({ holds, orgDelete: "none", why, ...more });

export const STORED_TABLES: Readonly<Record<string, StoredTable>> = {
  user: notOfOrg("A person's name, email address and picture", "Belongs to the person, not to an organization"),
  session: notOfOrg("Where a person is signed in: network address, browser, a digest of the session token", "Belongs to the person", { person: "userId" }),
  account: notOfOrg("How a person signs in: a password hash, or the tokens of their sign-in with GitHub", "Belongs to the person", { person: "userId" }),
  verification: notOfOrg("A sign-in with GitHub that has begun", "Ends by itself within minutes and names no organization"),

  studio_orgs: { holds: "An organization's name", orgDelete: "now", why: "Its own id is the key" },
  studio_org_members: ofOrg("Who is in an organization, and their role", { person: "user_id" }),
  studio_org_invites: ofOrg("Invited email addresses, and who invited them", { person: "invited_by" }),
  studio_mcp_tokens: ofOrg("Agent tokens: name, scopes, a digest", { person: "user_id", project: "project_id" }),
  studio_oauth_clients: ofOrg("The organization's own OAuth clients, encrypted", { person: "updated_by" }),
  studio_push_subscriptions: ofOrg("Devices that get notifications", { person: "user_id" }),
  deploy_tokens: ofOrg("Cloudflare tokens, encrypted", { person: "created_by" }),
  deploy_token_audit_log: ofOrg("Each use of a Cloudflare token"),
  connected_projects: ofOrg("Apps connected by address, and their status key, encrypted", { person: "created_by" }),
  connected_project_groups: {
    holds: "Which parts of a connected app run on bricks",
    orgDelete: "now",
    why: "Its project_id is the id of a connected app, which is not a project of Studio",
  },
  projects: ofOrg("A project's name and owner"),
  studio_project_templates: ofOrg("The template a project was made from", { project: "project_id" }),
  studio_beta_cohort_partners: ofOrg("Beta partners, with the owner's email address", { person: "owner_user_id" }),
  onboarding_funnel_events: ofOrg("Steps of connecting Cloudflare", { person: "actor_id", project: "project_id" }),
  studio_onboarding_events: ofOrg("First steps in Studio", { person: "actor_id", project: "project_id" }),
  studio_secret_vault: ofOrg("Secrets, encrypted", { person: "created_by", project: "project_id" }),
  studio_oauth_states: ofOrg("A connection that is being signed in to", { person: "created_by", project: "project_id" }),

  studio_push_sends: { holds: "When a device last got a notification of a project", project: "project_id", orgDelete: "now" },
  studio_builds: ofProject("Built files"),
  builds: ofProject("Built files"),
  mcp_files: ofProject("Built files an agent reads", false, "project"),
  mcp_builds: ofProject("The last build an agent made", false, "project"),
  project_environments: ofProject("Where a project is deployed, and what is there", true),
  project_deployments: ofProject("Deploys", true),
  deployments: ofProject("Deploys", true),
  deployment_steps: ofProject("The steps of each deploy"),
  deploy_restore_points: { ...ofProject("Points to go back to"), madeLater: true },
  sandbox_deploys: ofProject("Deploys to a sandbox"),
  studio_sandboxes: ofProject("Sandboxes", true),
  studio_connections_metadata: ofProject("Connections by name", true),
  studio_connection_requests: ofProject("Connections an agent asked for", true),
  px_connections: ofProject("The keys of connections, encrypted"),
  project_retention_settings: ofProject("How long runs are kept", true),
  studio_approval_requests: ofProject("Approvals that were asked for and given", true),
  data_browser_audit_log: ofProject("Changes made in the data browser, with the row before and after", true),
  px_runs: ofProject("Runs"),
  px_step_events: ofProject("Steps of runs"),
  px_logs: ofProject("Logs"),
  px_http_rollups: ofProject("Request counts"),
  px_queue_metrics: ofProject("Queue counts"),

  studio_audit_logs: { holds: "Who did what and when", orgDelete: "kept", why: "The log of what was done. Email addresses are taken out of it." },
  studio_audit_log: { holds: "The same log for older reads", orgDelete: "kept", why: "As studio_audit_logs" },
  studio_suspensions: { holds: "Who and what is suspended", orgDelete: "kept", why: "Until the suspension is undone (docs/sign-up-controls.md)" },
  studio_limit_uses: {
    holds: "Which person made or used what, for the usage limits",
    org: "org",
    person: "person",
    orgDelete: "kept",
    why: "What was used today counts until the day is over, so that deleting and making again does not get round a limit. The rest goes with the organization.",
  },
  studio_project_purges: {
    holds: "Deleted projects whose contents are not removed yet",
    orgDelete: "kept",
    why: "Each row goes when its project's contents are removed",
  },
  studio_deletions: { holds: "The ids of what was deleted, and nothing else about it", orgDelete: "kept", why: "Refuses a write that was under way" },

  studio_sign_up_list: notOfOrg("Email addresses that wait or are invited to this Studio", "Kept for the times in docs/sign-up-controls.md"),
  studio_sign_up_codes: notOfOrg("Digests of sign-up codes", "15 minutes"),
  studio_switches: notOfOrg("Who threw an operator's switch", "Until it is undone"),
  px_rate_limits: notOfOrg("Counters under a digest", "About a day"),
  px_control_requests: notOfOrg("Ids of signed requests that were already used", "Names nobody"),
};

/** Durable Objects by class name. Each object belongs to one project and is wiped by purgeProjectState. */
export const STORED_OBJECTS: Readonly<Record<string, string>> = {
  BlueprintDO: "A project's blueprint, its revisions, proposals, pinned outputs and test runs",
  SandboxDO: "A project's sandbox with its database, files and secrets, and its test data",
};

const quoted = (name: string) => `"${name}"`;
/** Deleted, and not made again since: a project's name can be used again, and a personal organization always has the same id. */
const deleted = (kind: "person" | "organization" | "project", id: string) => {
  const row = { person: null, organization: "studio_orgs WHERE id", project: "projects WHERE project_id" }[kind];
  const again = row ? ` AND NOT EXISTS (SELECT 1 FROM ${row} = ${id})` : "";
  return `(EXISTS (SELECT 1 FROM studio_deletions WHERE kind = '${kind}' AND id = ${id})${again})`;
};

/** One name for the trigger that keeps the audit log as it was written, wherever it is made. */
export const AUDIT_LOG_NO_UPDATE_DDL = `CREATE TRIGGER IF NOT EXISTS trg_studio_audit_logs_only_address_goes BEFORE UPDATE ON studio_audit_logs
  WHEN NOT (${["rowid", "id", "ts", "org_id", "project_id", "actor_type", "actor_id", "actor", "action", "status", "target_ref", "ip_hash", "created_at"]
    .map((column) => `NEW.${column} IS OLD.${column}`)
    .join(" AND ")}
    AND NEW.metadata_json IS json_remove(OLD.metadata_json, '$.email') AND NEW.details_json IS json_remove(OLD.details_json, '$.email'))
  BEGIN SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE: UPDATE and DELETE are forbidden on studio_audit_logs'); END`;

/**
 * The last part of Studio's schema step: the ids of what was deleted, and a trigger on each table above that refuses a new row
 * of it. A request that was under way when something was deleted leaves nothing behind that way, whatever it was doing, and no
 * request asks anything more.
 */
export async function ensureDeletionGuards(db: D1Like): Promise<void> {
  const guards = Object.entries(STORED_TABLES).flatMap(([table, stored]) => {
    if (stored.madeLater) return [];
    const refused = [
      ...(stored.org ? [deleted("organization", `NEW.${quoted(stored.org)}`)] : []),
      ...(stored.person ? [deleted("person", `NEW.${quoted(stored.person)}`)] : []),
      ...(stored.project ? [deleted("project", `NEW.${quoted(stored.project)}`)] : []),
    ];
    if (refused.length === 0) return [];
    return [
      `CREATE TRIGGER IF NOT EXISTS trg_not_deleted_${table} BEFORE INSERT ON ${quoted(table)} WHEN ${refused.join(" OR ")}
       BEGIN SELECT RAISE(ABORT, 'OWNER_DELETED: the person, organization or project of this row was deleted'); END`,
    ];
  });
  await db.batch(
    [
      "CREATE INDEX IF NOT EXISTS studio_mcp_tokens_org_project_idx ON studio_mcp_tokens(org_id, project_id)",
      "CREATE TABLE IF NOT EXISTS studio_deletions (kind TEXT NOT NULL CHECK (kind IN ('person', 'organization', 'project')), id TEXT NOT NULL, at TEXT NOT NULL, by_person TEXT, PRIMARY KEY (kind, id))",
      "DROP TRIGGER IF EXISTS trg_studio_audit_logs_no_update",
      AUDIT_LOG_NO_UPDATE_DDL,
      ...guards,
    ].map((sql) => db.prepare(sql)),
  );
}

/**
 * Everything of an organization that goes at once, for one batch: access to it ends with it. The caller purges its projects
 * next (their markers are in studio_project_purges). Written by table, so that a table added to the list above is included.
 */
export function deleteOrganizationStatements(db: D1Like, orgId: string, byPerson: string, at: string): D1Statement[] {
  const now = Object.entries(STORED_TABLES).filter(([, stored]) => stored.orgDelete === "now" && stored.org);
  return [
    db
      .prepare("INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person) SELECT 'project', project_id, ?2, ?3 FROM projects WHERE org_id = ?1")
      .bind(orgId, at, byPerson),
    db.prepare("INSERT OR REPLACE INTO studio_deletions (kind, id, at, by_person) VALUES ('organization', ?1, ?2, ?3)").bind(orgId, at, byPerson),
    db
      .prepare(
        `INSERT INTO studio_project_purges (project_id, org_id, requested_at) SELECT project_id, org_id, ?2 FROM projects WHERE org_id = ?1
         ON CONFLICT(project_id) DO UPDATE SET org_id = excluded.org_id, requested_at = excluded.requested_at`,
      )
      .bind(orgId, at),
    // These two find their rows through another table, so they go before it.
    db.prepare("DELETE FROM connected_project_groups WHERE project_id IN (SELECT id FROM connected_projects WHERE org_id = ?)").bind(orgId),
    db
      .prepare(
        `DELETE FROM studio_push_sends WHERE project_id IN (SELECT project_id FROM projects WHERE org_id = ?1)
           OR subscription_id IN (SELECT id FROM studio_push_subscriptions WHERE org_id = ?1)`,
      )
      .bind(orgId),
    ...now.map(([table, stored]) => db.prepare(`DELETE FROM ${quoted(table)} WHERE ${quoted(stored.org!)} = ?`).bind(orgId)),
    db.prepare("DELETE FROM studio_limit_uses WHERE org = ? AND kind IN ('organization', 'project', 'sandbox')").bind(orgId),
    ...["studio_audit_logs", "studio_audit_log"].map((table) =>
      db
        .prepare(
          `UPDATE ${table} SET details_json = json_remove(details_json, '$.email')${table === "studio_audit_logs" ? ", metadata_json = json_remove(metadata_json, '$.email')" : ""}
           WHERE org_id = ? AND (json_type(details_json, '$.email') IS NOT NULL${table === "studio_audit_logs" ? " OR json_type(metadata_json, '$.email') IS NOT NULL" : ""})`,
        )
        .bind(orgId),
    ),
    db.prepare("DELETE FROM studio_orgs WHERE id = ?").bind(orgId),
  ];
}
