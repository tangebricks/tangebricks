import type { D1Like } from "@tangebricks/sdk";
import { DATA_SWEEPS_DDL } from "./old-run-data.ts";
import { addMissingColumns } from "./studio-schema-check.ts";

// Story 16.8: every place where Studio keeps something about a person, an organization or a project, and what becomes of it
// when that is deleted. test/stored-data.test.ts compares this list with the real database and with wrangler.jsonc, so a new
// table or Durable Object fails there until somebody decides about it here. docs/what-studio-stores.md is the same list for people,
// and the test compares it too.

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
  /**
   * When a person is deleted, in the organizations that go on (those they were alone in go with all they hold, as `orgDelete`
   * says). "now": their rows go in the batch that ends their access. "kept": the rows stay, for the reason in `personWhy`, and
   * an email address of theirs in them does not. "none": it names no person. person-deletion.ts does it.
   */
  personDelete: "now" | "kept" | "none";
  /** Why a person's rows stay, or how they are found where `person` does not say it. */
  personWhy?: string;
  /** Made on first use by its own feature, not by the schema step: no trigger. A deploy writes its steps first, and is refused there. */
  madeLater?: true;
  /** Why rows stay, or why the list has nothing to delete there. */
  why?: string;
}

/** What becomes of the rows of a person who is deleted. */
type OfPerson = Pick<StoredTable, "personDelete" | "personWhy">;
const PERSON_GOES: OfPerson = { personDelete: "now" };
const personStays = (personWhy: string): OfPerson => ({ personDelete: "kept", personWhy });
/** As when a member is removed: the organization needs it, and nothing maps the random id to a person any more. */
/** Like ONLY_THEIR_ID, for rows with the name of a Cloudflare account. */
const WITHOUT_ADDRESS = personStays(
  "The organization goes on using it. It names the person only by a random id, and an address in the name of a Cloudflare account is taken out.",
);
const ONLY_THEIR_ID = personStays("The organization goes on using it. It names the person only by a random id, which says nothing after the deletion.");
const NAMES_NOBODY: OfPerson = { personDelete: "none" };
const goesBy = (personWhy: string): OfPerson => ({ personDelete: "now", personWhy });

const ofProject = (holds: string, person: OfPerson, org = false, project = "project_id"): StoredTable => ({
  holds,
  ...person,
  project,
  ...(org ? { org: "org_id" } : {}),
  orgDelete: "purge",
});
const ofOrg = (holds: string, person: OfPerson, more: Partial<StoredTable> = {}): StoredTable => ({
  holds,
  org: "org_id",
  orgDelete: "now",
  ...person,
  ...more,
});
const notOfOrg = (holds: string, why: string, person: OfPerson, more: Partial<StoredTable> = {}): StoredTable => ({
  holds,
  orgDelete: "none",
  why,
  ...person,
  ...more,
});

export const STORED_TABLES: Readonly<Record<string, StoredTable>> = {
  user: notOfOrg("A person's name, email address and picture", "Belongs to the person, not to an organization", PERSON_GOES),
  session: notOfOrg("Where a person is signed in: network address, browser, a digest of the session token", "Belongs to the person", PERSON_GOES, {
    person: "userId",
  }),
  account: notOfOrg(
    "How a person signs in: a password hash, or GitHub's id for them. The tokens GitHub gives are not stored",
    "Belongs to the person",
    PERSON_GOES,
    {
      person: "userId",
    },
  ),
  verification: notOfOrg(
    "A sign-in with GitHub that has begun",
    "Ends by itself within minutes and names no organization",
    goesBy("Found by the person's id or address in its value"),
  ),

  studio_orgs: {
    ...personStays("The name of an organization that goes on. An address in it is taken out, and the person's name where Studio made it from that."),
    holds: "An organization's name",
    orgDelete: "now",
    why: "Its own id is the key",
  },
  studio_org_members: ofOrg("Who is in an organization, and their role", PERSON_GOES, { person: "user_id" }),
  studio_org_invites: ofOrg(
    "Invited email addresses, and who invited them",
    personStays("Those sent to the person go, by their address. Those they sent stay and can't be accepted any more, as when a member is removed."),
    { person: "invited_by" },
  ),
  studio_mcp_tokens: ofOrg("Agent tokens: name, scopes, a digest", PERSON_GOES, { person: "user_id", project: "project_id" }),
  studio_oauth_clients: ofOrg("The organization's own OAuth clients, encrypted", ONLY_THEIR_ID, { person: "updated_by" }),
  studio_push_subscriptions: ofOrg("Devices that get notifications", PERSON_GOES, { person: "user_id" }),
  // The tokens of a sign-in stay, revoked, until Cloudflare was told that it ended (organization-deletion.ts).
  deploy_tokens: ofOrg("Cloudflare tokens, and the tokens and accounts of a sign-in with Cloudflare, encrypted", WITHOUT_ADDRESS, { person: "created_by" }),
  cloudflare_sign_ins: ofOrg("A sign-in with Cloudflare that has begun", PERSON_GOES, { person: "user_id", project: "project_id" }),
  deploy_token_audit_log: ofOrg("Each use of a Cloudflare token", ONLY_THEIR_ID),
  connected_projects: ofOrg("Apps connected by address, and their status key, encrypted", ONLY_THEIR_ID, { person: "created_by" }),
  connected_project_groups: {
    ...NAMES_NOBODY,
    holds: "Which parts of a connected app run on bricks",
    orgDelete: "now",
    why: "Its project_id is the id of a connected app, which is not a project of Studio",
  },
  projects: ofOrg("A project's name and owner", NAMES_NOBODY),
  studio_project_templates: ofOrg("The template a project was made from", NAMES_NOBODY, { project: "project_id" }),
  studio_beta_cohort_partners: ofOrg(
    "Beta partners, with the owner's email address",
    personStays("The organization's place in the beta. The address is taken out."),
    { person: "owner_user_id" },
  ),
  onboarding_funnel_events: ofOrg("Steps of connecting Cloudflare", WITHOUT_ADDRESS, { person: "actor_id", project: "project_id" }),
  studio_onboarding_events: ofOrg("First steps in Studio", WITHOUT_ADDRESS, { person: "actor_id", project: "project_id" }),
  studio_secret_vault: ofOrg("Secrets, encrypted", ONLY_THEIR_ID, { person: "created_by", project: "project_id" }),
  studio_oauth_states: ofOrg("A connection that is being signed in to", PERSON_GOES, { person: "created_by", project: "project_id" }),

  studio_push_sends: {
    ...goesBy("Those of the person's devices"),
    holds: "When a device last got a notification of a project",
    project: "project_id",
    orgDelete: "now",
  },
  studio_builds: ofProject("Built files", NAMES_NOBODY),
  builds: ofProject("Built files", NAMES_NOBODY),
  mcp_files: ofProject("Built files an agent reads", NAMES_NOBODY, false, "project"),
  mcp_builds: ofProject("The last build an agent made", NAMES_NOBODY, false, "project"),
  project_environments: ofProject(
    "Where a project is deployed, and what is there",
    personStays("The organization's app. An address in the name of its Cloudflare account is taken out."),
    true,
  ),
  project_deployments: ofProject("Deploys", ONLY_THEIR_ID, true),
  deployments: ofProject("Deploys", ONLY_THEIR_ID, true),
  environment_deploy_claims: ofProject("Which deploy runs, and the names of secrets a failed one may have changed", NAMES_NOBODY, true),
  deployment_steps: ofProject("The steps of each deploy", NAMES_NOBODY),
  deploy_restore_points: { ...ofProject("Points to go back to", NAMES_NOBODY), madeLater: true },
  sandbox_deploys: ofProject("Deploys to a sandbox", NAMES_NOBODY),
  studio_sandboxes: ofProject("Sandboxes", NAMES_NOBODY, true),
  studio_connections_metadata: ofProject("Connections by name", ONLY_THEIR_ID, true),
  studio_connection_requests: ofProject("Connections an agent asked for", ONLY_THEIR_ID, true),
  px_connections: ofProject("The keys of connections, encrypted", NAMES_NOBODY),
  project_retention_settings: ofProject("How long runs are kept", ONLY_THEIR_ID, true),
  studio_data_sweeps: ofProject("When old runs and logs of a project were last deleted", NAMES_NOBODY),
  studio_approval_requests: ofProject("Approvals that were asked for and given", WITHOUT_ADDRESS, true),
  data_browser_audit_log: ofProject("Changes made in the data browser, with the row before and after", ONLY_THEIR_ID, true),
  px_runs: ofProject("Runs", NAMES_NOBODY),
  px_step_events: ofProject("Steps of runs", NAMES_NOBODY),
  px_logs: ofProject("Logs", NAMES_NOBODY),
  px_http_rollups: ofProject("Request counts", NAMES_NOBODY),
  px_queue_metrics: ofProject("Queue counts", NAMES_NOBODY),

  studio_audit_logs: {
    ...personStays("The log of what was done, by a random id. The person's address is taken out of every entry."),
    holds: "Who did what and when",
    orgDelete: "kept",
    why: "The log of what was done. Email addresses are taken out of it.",
  },
  studio_audit_log: { ...personStays("As studio_audit_logs"), holds: "The same log for older reads", orgDelete: "kept", why: "As studio_audit_logs" },
  studio_suspensions: {
    ...personStays("A suspended person can't delete their account. Ids of operators."),
    holds: "Who and what is suspended",
    orgDelete: "kept",
    why: "Until the suspension is undone (docs/sign-up-controls.md)",
  },
  studio_limit_uses: {
    ...personStays(
      "What an organization that goes on has used. What the person used today, and that they made an organization that goes on, is counted under a digest of their address for a new account, so that deleting and signing up again does not get round a limit.",
    ),
    holds: "Which person made or used what, for the usage limits",
    org: "org",
    person: "person",
    orgDelete: "kept",
    why: "What was used today counts until the day is over, so that deleting and making again does not get round a limit. The rest goes with the organization.",
  },
  studio_project_purges: {
    ...NAMES_NOBODY,
    holds: "Deleted projects whose contents are not removed yet",
    orgDelete: "kept",
    why: "Each row goes when its project's contents are removed",
  },
  studio_deletions: {
    ...personStays("Refuses a write that was under way, by a random id"),
    holds: "The ids of what was deleted, and how many Cloudflare sign-ins were not confirmed as ended",
    orgDelete: "kept",
    why: "Refuses a write that was under way",
  },

  studio_person_closings: ofOrg(
    "People who were deleted and whose live connections to an organization may not be closed yet, by id",
    personStays("Each row goes when the connections are closed"),
  ),

  studio_sign_up_list: notOfOrg(
    "Email addresses that wait or are invited to this Studio",
    "Kept for the times in docs/sign-up-controls.md",
    goesBy("By the person's address"),
  ),
  studio_sign_up_codes: notOfOrg(
    "Digests of the codes that were sent by email: to sign up, to confirm an address, to set a new password",
    "15 minutes",
    personStays("Digests only, for 15 minutes"),
  ),
  studio_terms_acceptances: notOfOrg("Which version of the terms a person accepted, and when", "Belongs to the person", PERSON_GOES, { person: "user_id" }),
  studio_switches: notOfOrg("Who threw an operator's switch", "Until it is undone", personStays("An operator's id")),
  px_rate_limits: notOfOrg("Counters under a digest", "About a day", personStays("Digests only, for about a day")),
  px_control_requests: notOfOrg("Ids of signed requests that were already used", "Names nobody", NAMES_NOBODY),
};

/** Durable Objects by class name. Each object belongs to one project and is wiped by purgeProjectState. */
export const STORED_OBJECTS: Readonly<Record<string, string>> = {
  BlueprintDO: "A project's blueprint, its revisions, proposals, pinned outputs and test runs",
  SandboxDO: "A project's sandbox with its database, files and secrets, and its test data",
};

/** The answer to a request that was under way when its person, organization or project was deleted. */
export const OWNER_DELETED = {
  code: "OWNER_DELETED",
  message: "This was deleted while your request was running, so your change was not saved.",
} as const;

/** Whether `error` comes from a trigger below, also when a Durable Object or the database client passed it on. */
export function isOwnerDeleted(error: unknown): boolean {
  return error instanceof Error && (error.message.includes("OWNER_DELETED:") || isOwnerDeleted(error.cause));
}

const quoted = (name: string) => `"${name}"`;
/** Deleted. A project's name can be used again, so for a project also: and not made again since. Other ids never come back. */
const deleted = (kind: "person" | "organization" | "project", id: string) => {
  const again = kind === "project" ? ` AND NOT EXISTS (SELECT 1 FROM projects WHERE project_id = ${id})` : "";
  return `(EXISTS (SELECT 1 FROM studio_deletions WHERE kind = '${kind}' AND id = ${id})${again})`;
};

/** Whether `project` was deleted and nothing has its name now. A database without the tables has deleted nothing. */
export async function isProjectDeleted(db: D1Like, project: string): Promise<boolean> {
  try {
    return (
      (await db
        .prepare(`SELECT 1 AS n WHERE ${deleted("project", "?1")}`)
        .bind(project)
        .first()) !== null
    );
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : "")) return false;
    throw error;
  }
}

/**
 * Without the two keys that may hold an email address: `email`, and `accountName`, because Cloudflare names an account after
 * its owner's address. A row that is not JSON stays as it is; json_remove would fail, and with it the whole deletion.
 */
export const jsonWithoutAddress = (column: string) =>
  `CASE WHEN json_valid(${column}) THEN json_remove(${column}, '$.email', '$.accountName') ELSE ${column} END`;
export const jsonText = (column: string, key: "email" | "accountName") => `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.${key}') END`;

/** The JSON columns of the two logs. The first one holds what the others hold. */
export const LOGS_WITH_ADDRESSES = { studio_audit_logs: ["metadata_json", "details_json"], studio_audit_log: ["details_json"] } as const;
/** The rows of a log with an address in them. Written like this in a query too, they are found without reading the whole log. */
export const loggedEmail = (column: string) => `lower(${jsonText(column, "email")})`;
export const loggedAccount = (column: string) => `instr(${jsonText(column, "accountName")}, '@') > 0`;
const LOG_INDEXES = Object.entries(LOGS_WITH_ADDRESSES).flatMap(([table, [column]]) => [
  `CREATE INDEX IF NOT EXISTS ${table}_email_idx ON ${table}(${loggedEmail(column)}) WHERE ${loggedEmail(column)} IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ${table}_account_idx ON ${table}(org_id) WHERE ${loggedAccount(column)}`,
]);

/** One name for the trigger that keeps the audit log as it was written, wherever it is made. */
export const AUDIT_LOG_NO_UPDATE_DDL = `CREATE TRIGGER IF NOT EXISTS trg_studio_audit_logs_only_addresses_go BEFORE UPDATE ON studio_audit_logs
  WHEN NOT (${["rowid", "id", "ts", "org_id", "project_id", "actor_type", "actor_id", "actor", "action", "status", "target_ref", "ip_hash", "created_at"]
    .map((column) => `NEW.${column} IS OLD.${column}`)
    .join(" AND ")}
    AND ${["metadata_json", "details_json"].map((column) => `NEW.${column} IS ${jsonWithoutAddress(`OLD.${column}`)}`).join(" AND ")})
  BEGIN SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE: UPDATE and DELETE are forbidden on studio_audit_logs'); END`;

/**
 * The last part of Studio's schema step: the ids of what was deleted, and a trigger on each table above that refuses a new row
 * of it. A request that was under way when something was deleted leaves nothing behind that way, whatever it was doing, and no
 * request asks anything more. It costs an insert one look in the index of studio_deletions for each owner its row names.
 *
 * A database that has the triggers is only asked for their names. A table that is not there gets its trigger when it is made:
 * that changes the schema, so this step runs again. A trigger with another condition needs another name.
 */
export async function ensureDeletionGuards(db: D1Like): Promise<void> {
  const answers = await db.batch(
    [
      "CREATE INDEX IF NOT EXISTS studio_mcp_tokens_org_project_idx ON studio_mcp_tokens(org_id, project_id)",
      "CREATE TABLE IF NOT EXISTS studio_deletions (kind TEXT NOT NULL CHECK (kind IN ('person', 'organization', 'project')), id TEXT NOT NULL, at TEXT NOT NULL, by_person TEXT, cloudflare_not_confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, id))",
      "CREATE INDEX IF NOT EXISTS studio_deletions_by_person_idx ON studio_deletions(by_person, at)",
      "CREATE TABLE IF NOT EXISTS studio_person_closings (person TEXT NOT NULL, org_id TEXT NOT NULL, token_ids TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (person, org_id))",
      "DROP TRIGGER IF EXISTS trg_studio_audit_logs_no_update",
      "DROP TRIGGER IF EXISTS trg_studio_audit_logs_only_address_goes",
      ...LOG_INDEXES,
      AUDIT_LOG_NO_UPDATE_DDL,
      DATA_SWEEPS_DDL,
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') UNION ALL SELECT 'px_runs.env_name' FROM sqlite_master WHERE name = 'px_runs' AND sql LIKE '%env_name%'",
    ].map((sql) => db.prepare(sql)),
  );
  const there = new Set(((answers.at(-1)?.results ?? []) as Array<{ name: string }>).map((row) => row.name));
  // Story 16.9: preview or production, for how long a run is kept. Studio's own column; asked for here to save a round trip.
  if (there.has("px_runs") && !there.has("px_runs.env_name") && !(await addMissingColumns(db, [{ table: "px_runs", column: "env_name", type: "TEXT" }])))
    throw new Error("px_runs.env_name could not be added"); // the next request tries again
  const missing = Object.entries(STORED_TABLES).flatMap(([table, stored]) => {
    const name = `trg_not_deleted_${table}`;
    const refused = [
      ...(stored.org ? [deleted("organization", `NEW.${quoted(stored.org)}`)] : []),
      ...(stored.person ? [deleted("person", `NEW.${quoted(stored.person)}`)] : []),
      ...(stored.project ? [deleted("project", `NEW.${quoted(stored.project)}`)] : []),
    ];
    if (stored.madeLater || refused.length === 0 || !there.has(table) || there.has(name)) return [];
    return [
      `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE INSERT ON ${quoted(table)} WHEN ${refused.join(" OR ")}
       BEGIN SELECT RAISE(ABORT, 'OWNER_DELETED: the person, organization or project of this row was deleted'); END`,
    ];
  });
  if (missing.length > 0) await db.batch(missing.map((sql) => db.prepare(sql)));
}
