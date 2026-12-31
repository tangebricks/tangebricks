// Story 16.8: which of what Studio keeps (stored-data.ts) goes into the file a person or an owner downloads, column by
// column. A table or column nobody decided about fails test/data-export.test.ts: decide here whether it goes into a file, or
// say in words why it does not. The reasons of whole tables are written into the file itself.
//
// Never in a file: a secret, token, digest, encrypted text, key hint, signing key, or an address on the network that lets
// its holder in. docs/export-your-data.md describes the file for people.

import { orgSuspendedSql, personSuspendedSql } from "./suspension-sql.ts";

/** One list in a file, read from one table. */
export interface ExportPart {
  /** Its name in the file, and in `?list=`. */
  name: string;
  /** What it is, in words for people. */
  what: string;
  columns: readonly string[];
  /**
   * More fields, as SQL over the row `t`. Binds of every query: ?1 the person, ?2 the organization, ?3 the project, ?4 the
   * person's address, ?5 the time now.
   */
  also?: Readonly<Record<string, string>>;
  /** Which rows, where the columns named in stored-data.ts do not say it. */
  where?: string;
  /** One object in place of a list. */
  single?: true;
  /** Newest first by this column, which an index has. Without it: as the rows were written, newest first. */
  by?: string;
  /** How many rows one query takes, and how many one file holds (default: the same). */
  page?: number;
  most?: number;
}

export interface TableExport {
  /** In the file of a person: rows about them. */
  person?: ExportPart;
  /** In the file of an organization. */
  organization?: ExportPart;
  /** In each project of an organization's file. */
  project?: ExportPart;
  /** Columns that go into no file, separated by commas, and why. */
  without?: Readonly<Record<string, string>>;
  /** Why nothing of this table is in a file. */
  leftOut?: string;
}

const ITS_ORGANIZATION = "The file is about one organization";
const ITS_PROJECT = "Each project has its own lists";
const INTERNAL = "An internal id that nothing in the file refers to";
const SECRET = "A secret, or what is needed to read or guess one";
const FINGERPRINT = "A fingerprint Studio compares versions with; it says nothing by itself";
const RUNS =
  "Data that went through your app, often about the people who use it. A Studio with the daily clean-up on deletes it after the days set for the project. See it under Runs, Logs and Health.";
const BUILT = "Studio makes it again from the blueprint";
const SHORT_LIVED = "Exists for some minutes while somebody signs in, and holds secrets of that sign-in";

/** Whether the person ?1 can open the organization of the row `t` now: only then do they see more of it than that it was theirs. */
const STILL_IN = `EXISTS (SELECT 1 FROM studio_org_members im WHERE im.org_id = t.org_id AND im.user_id = ?1) AND NOT ${orgSuspendedSql("t.org_id")}`;
const ifStillIn = (...columns: string[]) => Object.fromEntries(columns.map((column) => [column, `CASE WHEN ${STILL_IN} THEN t.${column} END`]));

export const EXPORT_TABLES: Readonly<Record<string, TableExport>> = {
  user: {
    person: {
      name: "profile",
      what: "Your account: name, email address and picture",
      columns: ["id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt"],
      where: `t."id" = ?1`,
      single: true,
    },
  },
  account: {
    person: {
      name: "waysToSignIn",
      what: 'How you sign in. "credential" is email address and password; for another service, accountId is your id there',
      columns: ["providerId", "accountId", "scope", "createdAt", "updatedAt"],
    },
    without: {
      "accessToken, refreshToken, idToken, password": SECRET,
      "id, userId": INTERNAL,
      "accessTokenExpiresAt, refreshTokenExpiresAt": "About tokens that are not in the file",
    },
  },
  session: {
    person: {
      name: "sessions",
      what: "Where you are signed in: network address, browser, since when",
      columns: ["createdAt", "updatedAt", "expiresAt", "ipAddress", "userAgent"],
    },
    without: { token: SECRET, "id, userId": INTERNAL },
  },
  verification: { leftOut: SHORT_LIVED },

  studio_orgs: {
    organization: {
      name: "organization",
      what: "The organization",
      columns: ["id", "name", "slug", "created_at"],
      where: "t.id = ?2",
      single: true,
    },
  },
  studio_org_members: {
    person: {
      name: "memberships",
      what: "The organizations you are in, and your role there",
      columns: ["org_id", "role", "created_at"],
      also: { org_name: "(SELECT o.name FROM studio_orgs o WHERE o.id = t.org_id)" },
    },
    organization: {
      name: "members",
      what: "Who is in the organization, by name and role. Their email addresses are not in the file",
      columns: ["user_id", "role", "created_at"],
      also: { name: `(SELECT u."name" FROM "user" u WHERE u."id" = t.user_id)` },
      most: 1000,
    },
  },
  studio_org_invites: {
    person: {
      name: "invitationsToYou",
      what: "Invitations to your email address. The organization is named while you can still accept",
      columns: ["role", "status", "created_at", "expires_at", "responded_at"],
      also: {
        org_name: `CASE WHEN t.status = 'pending' AND t.expires_at > ?5 AND NOT ${orgSuspendedSql("t.org_id")} AND NOT ${personSuspendedSql("t.invited_by")}
          THEN (SELECT o.name FROM studio_orgs o WHERE o.id = t.org_id) END`,
      },
      where: "t.email = ?4",
    },
    organization: {
      name: "invitations",
      what: "Invitations to the organization, without the invited addresses",
      columns: ["role", "status", "created_at", "expires_at", "responded_at", "invited_by"],
    },
    without: {
      email: "Somebody else's address",
      responded_by: "Who accepted is in the members and the activity",
      issued_at: "When the invitation was last sent again; the activity says it",
      id: INTERNAL,
      org_id: ITS_ORGANIZATION,
    },
  },
  studio_mcp_tokens: {
    person: {
      name: "agentTokens",
      what: "Tokens that let an agent work for you: name, scopes and dates, never the token",
      columns: ["id", "client_name", "scopes", "created_at", "last_used_at", "revoked_at"],
      also: ifStillIn("org_id", "project_id"),
      most: 500,
    },
    organization: {
      name: "agentTokens",
      what: "Tokens of the organization's agents: name, scopes, dates, and for whom they act, never the token",
      columns: ["id", "client_name", "scopes", "user_id", "project_id", "created_at", "last_used_at", "revoked_at"],
      most: 500,
    },
    without: { token_hash: SECRET },
  },
  studio_oauth_clients: {
    organization: {
      name: "signInClients",
      what: "Your own OAuth clients for connecting apps, without their secrets",
      columns: ["app", "client_id", "updated_by", "updated_at"],
    },
    without: { "ciphertext_b64, iv_b64": SECRET, org_id: ITS_ORGANIZATION },
  },
  studio_push_subscriptions: {
    person: {
      name: "devices",
      what: "Your devices that get notifications",
      columns: ["device_label", "created_at", "last_seen_at", "last_success_at", "expires_at"],
    },
    without: {
      "endpoint, endpoint_hash, p256dh, auth": "Whoever has them can send to the device",
      "vapid_key_id, failure_count": "For sending only",
      "id, user_id, org_id": INTERNAL,
    },
  },
  deploy_tokens: {
    organization: {
      name: "cloudflareAccounts",
      what: "Cloudflare accounts that were connected, without the tokens",
      columns: [
        "token_ref",
        "account_id",
        "account_name",
        "scopes",
        "status",
        "auth_kind",
        "created_by",
        "created_at",
        "last_verified_at",
        "revoked_at",
        "pending_at",
      ],
      // One that is not connected yet is shown only to the person who began it.
      where: "t.org_id = ?2 AND (t.pending_at IS NULL OR t.created_by = ?1)",
    },
    without: {
      "ciphertext, iv, wrapped_dek, dek_iv, kek_version, token_last4": SECRET,
      "oauth_client_id, oauth_expires_at, oauth_lock, oauth_lock_until": "For renewing a sign-in with Cloudflare only",
      oauth_choice_json: "The accounts to choose from while somebody connects one",
      last_check_json: "What Cloudflare answered to the last check. Check the account again in Studio to see it",
      org_id: ITS_ORGANIZATION,
    },
  },
  cloudflare_sign_ins: { leftOut: SHORT_LIVED },
  deploy_token_audit_log: {
    organization: {
      name: "cloudflareAccountUses",
      what: "When Studio used a Cloudflare account, for which deploy",
      columns: ["token_ref", "actor", "deploy_id", "action", "created_at"],
      most: 1000,
    },
    without: { audit_id: INTERNAL, org_id: ITS_ORGANIZATION },
  },
  connected_projects: {
    organization: {
      name: "connectedApps",
      what: "Apps that are connected by their address",
      columns: ["id", "name", "base_url", "token_ref", "dataset", "created_by", "created_at"],
    },
    without: { "status_key_ciphertext, status_key_iv, status_key_hint": SECRET, org_id: ITS_ORGANIZATION },
  },
  connected_project_groups: {
    organization: {
      name: "connectedAppParts",
      what: "Which parts of a connected app run on bricks, and since when",
      columns: ["project_id", "group", "handler", "first_seen_at"],
      where: "t.project_id IN (SELECT c.id FROM connected_projects c WHERE c.org_id = ?2)",
      most: 1000,
    },
  },
  projects: {
    project: {
      name: "project",
      what: "The project's name and its latest revision",
      columns: ["project_id", "display_name", "current_revision", "updated_at"],
      where: "t.project_id = ?3 AND t.org_id = ?2",
      single: true,
    },
    without: { unique_id: INTERNAL, semantic_hash: FINGERPRINT, org_id: ITS_ORGANIZATION },
  },
  studio_project_templates: {
    project: {
      name: "template",
      what: "The template the project was made from",
      columns: ["template_id", "revision", "applied_at"],
      single: true,
    },
    without: { project_id: ITS_PROJECT, org_id: ITS_ORGANIZATION },
  },
  studio_beta_cohort_partners: {
    leftOut: "What the people who run this Studio write down about a beta. Studio shows it only to them: ask them for it",
  },
  onboarding_funnel_events: {
    person: { name: "stepsOfConnectingCloudflare", what: "When you did which step of connecting a Cloudflare account", columns: ["step", "created_at"] },
    organization: {
      name: "stepsOfConnectingCloudflare",
      what: "Who did which step of connecting a Cloudflare account",
      columns: ["step", "actor_id", "project_id", "created_at"],
    },
    without: { metadata_json: "Technical details of the step, such as the page it was done on", event_id: INTERNAL, org_id: ITS_ORGANIZATION },
  },
  studio_onboarding_events: {
    person: { name: "firstSteps", what: "Your first steps in Studio", columns: ["step", "created_at"] },
    organization: { name: "firstSteps", what: "First steps in Studio", columns: ["step", "actor_id", "project_id", "created_at"] },
    without: { metadata_json: "Technical details of the step", event_id: INTERNAL, org_id: ITS_ORGANIZATION },
  },
  studio_secret_vault: {
    project: {
      name: "secrets",
      what: "Secrets by name, never their values",
      columns: ["ref", "kind", "label", "app_or_brick", "env_scope", "status", "created_by", "updated_at"],
    },
    without: { "ciphertext_b64, iv_b64, key_hint": SECRET, id: INTERNAL, project_id: ITS_PROJECT, org_id: ITS_ORGANIZATION },
  },
  studio_oauth_states: { leftOut: SHORT_LIVED },
  studio_push_sends: { leftOut: "Holds back a second notification within a minute" },

  studio_builds: { leftOut: BUILT },
  builds: { leftOut: BUILT },
  mcp_files: { leftOut: BUILT },
  mcp_builds: { leftOut: BUILT },
  project_environments: {
    project: {
      name: "environments",
      what: "Where the project is deployed",
      columns: ["env_name", "target_type", "account_id", "account_name", "token_ref", "deployed_rev", "status", "updated_at"],
    },
    without: {
      "build_hash, code_hash, graph_hash": FINGERPRINT,
      deployed_state_json: "Studio's working copy of what the deploy made in Cloudflare, with fingerprints of secrets. What is there, you see in Cloudflare",
      project_id: ITS_PROJECT,
      org_id: ITS_ORGANIZATION,
    },
  },
  deployments: {
    project: {
      name: "deploys",
      what: "Deploys, rollbacks and promotions",
      columns: [
        "deploy_id",
        "env_name",
        "revision",
        "action",
        "status",
        "reused_cached_build",
        "live_without_redeploy",
        "no_changes",
        "rollback_from_deploy_id",
        "worker_url",
        "version_id",
        "database_id",
        "actor_id",
        "created_at",
      ],
    },
    without: {
      "build_hash, code_hash, graph_hash": FINGERPRINT,
      state_json: "Studio's working copy of what the deploy made in Cloudflare, with fingerprints of secrets",
      project_id: ITS_PROJECT,
      org_id: ITS_ORGANIZATION,
    },
  },
  project_deployments: { leftOut: "The same deploys as under deploys, with less about them" },
  environment_deploy_claims: { leftOut: "Exists while a deploy runs, so that a second one waits" },
  deployment_steps: {
    project: {
      name: "deploySteps",
      what: "The steps of each deploy",
      columns: [
        "deploy_id",
        "env_name",
        "step_order",
        "step_name",
        "resource_kind",
        "resource_name",
        "action",
        "status",
        "summary",
        "created_at",
        "started_at",
        "finished_at",
        "duration_ms",
      ],
      most: 1000,
    },
    without: { step_id: INTERNAL, project_id: ITS_PROJECT },
  },
  deploy_restore_points: {
    project: {
      name: "restorePoints",
      what: "Moments the app's database can be set back to, as far as Studio knows that they are this organization's",
      columns: ["env_name", "deploy_id", "created_at"],
      // Another organization may have had a project with this name.
      where: "t.project_id = ?3 AND t.org_id = ?2 AND EXISTS (SELECT 1 FROM projects p WHERE p.project_id = ?3 AND p.org_id = ?2)",
    },
    without: {
      "bookmark, database_id": "Of use only to Cloudflare, for the database in your account",
      project_id: ITS_PROJECT,
      org_id: ITS_ORGANIZATION,
    },
  },
  sandbox_deploys: {
    project: {
      name: "sandboxDeploys",
      what: "Deploys to a sandbox",
      columns: ["deploy_id", "sandbox_id", "env_name", "status", "started_at", "finished_at", "failed_at", "duration_ms", "error_code", "failed_step"],
    },
    without: { project_id: ITS_PROJECT },
  },
  studio_sandboxes: {
    project: {
      name: "sandboxes",
      what: "Sandboxes, and how much they used",
      columns: [
        "sandbox_id",
        "deployed_rev",
        "preview_url",
        "status",
        "daily_requests_used",
        "d1_rows_used",
        "d1_bytes_used",
        "created_at",
        "expires_at",
        "destroyed_at",
      ],
    },
    without: {
      "build_hash, code_hash, graph_hash": FINGERPRINT,
      dispatch_namespace: "Where this Studio runs sandboxes",
      project_id: ITS_PROJECT,
      org_id: ITS_ORGANIZATION,
    },
  },
  studio_connections_metadata: {
    project: {
      name: "connections",
      what: "Connections to other apps by name, without their keys",
      columns: [
        "ref",
        "app",
        "auth_type",
        "label",
        "env_scope",
        "scopes_json",
        "status",
        "expires_at",
        "last_checked_at",
        "authorized_at",
        "created_by",
        "updated_at",
      ],
    },
    without: { key_hint: SECRET, id: INTERNAL, project_id: ITS_PROJECT, org_id: ITS_ORGANIZATION },
  },
  studio_connection_requests: {
    project: {
      name: "connectionRequests",
      what: "Connections an agent asked for",
      columns: ["app", "reason", "scopes_json", "suggested_ref", "status", "requested_by", "created_at", "resolved_at"],
    },
    without: { connect_url: "A link into Studio", request_id: INTERNAL, project_id: ITS_PROJECT, org_id: ITS_ORGANIZATION },
  },
  px_connections: {
    project: {
      name: "savedConnections",
      what: "Connections that have a key saved in Studio, by name, without the key",
      columns: ["ref", "app", "auth_type", "label", "env_name", "scopes_json", "status", "expires_at", "last_checked_at", "updated_at", "saved_for"],
    },
    without: {
      "ciphertext_b64, iv_b64, key_hint": SECRET,
      refresh_lock_until: "For renewing a key only",
      workspace_id: INTERNAL,
      project_id: ITS_PROJECT,
    },
  },
  project_retention_settings: {
    project: {
      name: "settings",
      what: "How long runs are kept, and what is left out of them",
      columns: [
        "env_name",
        "run_retention_days",
        "telemetry_retention_days",
        "capture_step_io_in_prod",
        "additional_redact_keys_json",
        "updated_by",
        "updated_at",
      ],
    },
    without: { project_id: ITS_PROJECT, org_id: ITS_ORGANIZATION },
  },
  studio_approval_requests: {
    project: {
      name: "approvals",
      what: "Approvals that were asked for and given",
      columns: [
        "id",
        "action",
        "env",
        "target",
        "blueprint_rev",
        "status",
        "requested_by_token",
        "decided_by_user",
        "summary_json",
        "created_at",
        "decided_at",
        "consumed_at",
        "expires_at",
      ],
    },
    without: { plan_fingerprint: FINGERPRINT, project_id: ITS_PROJECT, org_id: ITS_ORGANIZATION },
  },
  data_browser_audit_log: {
    project: {
      name: "changesInTheDataBrowser",
      what: "Who changed which row of the app's data in Studio, and when. What was in the row is not in the file",
      columns: ["env_name", "table_name", "row_id", "operation", "actor", "created_at"],
      most: 500,
    },
    without: {
      "before_snapshot, after_snapshot": "The app's own data, often about the people who use it. It is in the app's database",
      workspace_id: "Which customer of the app the row belongs to",
      audit_id: INTERNAL,
      project_id: ITS_PROJECT,
      org_id: ITS_ORGANIZATION,
    },
  },
  studio_data_sweeps: { leftOut: "Only when old runs and logs were last deleted. The page Data retention shows it" },
  px_runs: { leftOut: RUNS },
  px_step_events: { leftOut: RUNS },
  px_logs: { leftOut: RUNS },
  px_http_rollups: { leftOut: RUNS },
  px_queue_metrics: { leftOut: RUNS },

  studio_audit_logs: {
    person: {
      name: "whatYouDid",
      what: "What you did in Studio, from the activity logs. What your agents did is in the activity of the organization. For an organization you can no longer open: only what and when",
      columns: ["ts", "action", "status"],
      also: {
        ...ifStillIn("org_id", "project_id", "target_ref"),
        // Story 16.9: without the name of a Cloudflare account, which the activity log shows to owners and admins only.
        details_json: `CASE WHEN ${STILL_IN} AND json_valid(t.details_json) THEN json_remove(t.details_json, '$.accountName') END`,
      },
      where: "t.actor_id = ?1",
      by: "ts",
      page: 1000,
      most: 5000,
    },
    organization: {
      name: "activity",
      what: "The activity log: who did what and when. Email addresses, network addresses and key hints are taken out",
      columns: ["ts", "actor", "action", "status", "project_id", "target_ref", "details_json"],
      where: "t.org_id = ?2",
      by: "ts",
      page: 1000,
      most: 5000,
    },
    without: {
      ip_hash: "A fingerprint of a network address",
      metadata_json: "The same as the details",
      "actor_type, actor_id": "The actor says both",
      created_at: "The same as ts",
      id: INTERNAL,
    },
  },
  studio_audit_log: { leftOut: "A copy of the activity log for older parts of Studio" },
  studio_suspensions: { leftOut: "What is suspended can't be downloaded, so there is nothing to show. The people who run this Studio can tell you more" },
  studio_limit_uses: {
    person: {
      name: "countedForLimits",
      what: "What counts for you against the usage limits of this Studio",
      columns: ["kind", "at"],
      where: "t.kind IN ('organization', 'project', 'sandbox', 'sandbox_deploy', 'new_sandbox', 'invitation') AND t.person = ?1",
      most: 1000,
    },
    without: { ref: "Which thing it was; what you did says it", org: "May be an organization you are no longer in", person: "You" },
  },
  studio_project_purges: { leftOut: "Names of deleted projects until their contents are removed" },
  studio_deletions: { leftOut: "Ids of what was deleted, so that nothing is written for it any more" },

  studio_person_closings: { leftOut: "Ids of deleted accounts whose open connections may not be closed yet" },

  studio_sign_up_list: {
    person: {
      name: "waitingList",
      what: "Your place on the waiting list, or your invitation to this Studio",
      columns: ["state", "created_at", "expires_at"],
      where: "t.email = ?4",
    },
    without: { email: "The address of your profile" },
  },
  studio_sign_up_codes: { leftOut: "Codes sent by email, unreadable, for 15 minutes" },
  studio_terms_acceptances: {
    person: {
      name: "acceptedTerms",
      what: "Which versions of the terms of this Studio you accepted, and when",
      columns: ["version", "accepted_at"],
    },
    without: { user_id: INTERNAL },
  },
  studio_switches: { leftOut: "What the people who run this Studio have stopped" },
  px_rate_limits: { leftOut: "Counts requests under an unreadable name, for about a day" },
  px_control_requests: { leftOut: "Ids of requests between Studio and apps, so that none is used twice" },
};

/** The same for the tables in a project's own store (BlueprintDO). `list` is the name in the file. */
export const EXPORT_BLUEPRINT_TABLES: Readonly<
  Record<string, { list?: "blueprint" | "revisions" | "proposals"; columns?: readonly string[]; without?: Readonly<Record<string, string>>; leftOut?: string }>
> = {
  project_meta: {
    list: "blueprint",
    columns: ["current_revision", "current_state", "updated_at"],
    without: { "project_id, org_id": "The project's own entry says it", semantic_hash: FINGERPRINT, api_addresses_at_upgrade: INTERNAL },
  },
  revisions: {
    list: "revisions",
    columns: [
      "revision",
      "parent_revision",
      "rebased_from",
      "author_type",
      "author_id",
      "author_client",
      "author_on_behalf_of",
      "summary",
      "ops_json",
      "created_at",
    ],
    without: { inverse_ops_json: "How to undo the revision; it follows from the revisions before it", semantic_hash: FINGERPRINT },
  },
  proposals: {
    list: "proposals",
    columns: [
      "proposal_id",
      "base_rev",
      "actor_json",
      "summary",
      "ops_json",
      "status",
      "created_at",
      "reviewed_at",
      "reviewed_by",
      "rejection_reason",
      "accepted_rev",
      "accepted_op_ids_json",
    ],
    without: {
      project: ITS_PROJECT,
      "diff_json, proposed_state_json, proposed_readiness_json, plain_summary_json, risk_json":
        "Worked out from the proposed changes and the revision they start from",
    },
  },
  snapshots: { leftOut: "Follows from the revisions" },
  committed_ops: { leftOut: "Ids of changes, so that none is made twice" },
  telemetry_runs: { leftOut: RUNS },
  telemetry_events: { leftOut: RUNS },
  pinned_outputs: { leftOut: "Outputs of test runs that were kept for the next test. See them in the workflow" },
  approval_expiry_watch: { leftOut: "A timer" },
  approval_expiry_sent: { leftOut: "A timer" },
};

/** The Durable Objects of stored-data.ts that no file reads, and why. */
export const EXPORT_OBJECTS: Readonly<Record<string, string | null>> = {
  BlueprintDO: null,
  SandboxDO: "A sandbox and the test data are a copy to try things in: they hold secrets, end by themselves, and reading them would keep them alive longer",
};
