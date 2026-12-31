import type { DurableObject as CfDurableObject } from "cloudflare:workers";
import { STUDIO_PREVIEW_WORKSPACE } from "./preview-workspace.ts";
import { providerLinkStatements } from "./provider-link-schema.ts";
import type { SignUpSettings } from "./sign-up-controls.ts";
import { signUpStatements } from "./sign-up-schema.ts";
import { termsStatements } from "./terms.ts";
import { ensureDeletionGuards } from "./stored-data.ts";
import { namesBoundBy, reservedNameRefusal } from "./reserved-secret-names.ts";
import { environmentClaimStatements } from "./deploy/environment-claim-schema.ts";
import { addMissingColumns, isStudioSchemaCurrent, rememberStudioSchema } from "./studio-schema-check.ts";
import type { AddedColumn } from "./studio-schema-check.ts";
import { approvalInboxTitle, deliverInboxFrame, emitInboxEvent, inboxFrameOf } from "./inbox-events.ts";
import { agentConnectedFrameOf, deliverAgentFrame } from "./agent-events.ts";
import type { InboxFrame, InboxSocketTarget } from "./inbox-events.ts";
import { projectRemoved, refuseOtherHolder } from "./project-claim.ts";
import { recordedAfter } from "./recorded-after.ts";
import { wasCommittedAs } from "../../../packages/mcp-server/src/repeated-ops.ts";
import { ACCESS_ENDED_CLOSE_CODE, SOCKET_ID_PATTERN, mayHoldSocket, openSockets, socketSessionTag, socketTokenTag, socketUserTag } from "./socket-access.ts";
import { InboxPusher } from "./push/send.ts";
import { API_ADDRESSES_PATH, addressesAtUpgrade, addressesIn, noteAddressesAtUpgrade } from "./key-addresses.ts";
import { answerBlueprintPart } from "./blueprint-export.ts";
import { catalog } from "@tangebricks/assembler/catalog";

const DurableObjectBase = (await import("cloudflare:workers")
  .then((m) => m.DurableObject)
  .catch(
    () =>
      class {
        ctx: DurableObjectState;
        env: unknown;
        constructor(ctx: DurableObjectState, env: unknown) {
          this.ctx = ctx;
          this.env = env;
        }
      },
  )) as typeof CfDurableObject;

function createWebSocketUpgradeResponse(client: WebSocket): Response {
  try {
    return new Response(null, {
      status: 101,
      webSocket: client,
    } as unknown as ResponseInit);
  } catch {
    const res = new Response(null, { status: 200 });
    Object.defineProperty(res, "status", { value: 101 });
    Object.defineProperty(res, "webSocket", { value: client });
    return res;
  }
}
import {
  BlueprintExportError,
  OpSchema,
  applyOps,
  buildCatalogNodeRegistry,
  buildImportOps,
  carriesRestore,
  classifyApprovalRisk,
  collectOpTargets,
  computeReadiness,
  computeSemanticDiff,
  createEmptyBlueprint,
  describeProposal,
  evaluateProposalSelection,
  exportBlueprintBundle,
  inverseFingerprint,
  parseBlueprintBundle,
  replayCatalog,
  revertOpsPastRetired,
  semanticHash,
  triggerKindOf,
  stepsPutBackBy,
  withEndedStepKeys,
  keysKeptByImport,
  withKeysOfAddedSteps,
  withProposalDescription,
} from "@tangebricks/blueprint";

const catalogNodeRegistry = buildCatalogNodeRegistry(catalog);
/** Stored revisions are replayed with this: a brick retired since a revision was made does not make it unreadable. */
const historyCatalog = replayCatalog(catalog);
import type {
  BlueprintBundle,
  BlueprintState,
  BlueprintValidationError,
  InboxRisk,
  Op,
  ProposalReadContext,
  ProposalRecord,
  ProposalStatus,
  ReadinessResult,
  SemanticDiff,
} from "@tangebricks/blueprint";
import { savedKeyNames } from "./saved-key-names.ts";
import { PX_RATE_LIMITS_DDL, applyMigration, hashLegacySessionTokensOnce } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { PX_TELEMETRY_MIGRATION_SQL, ensureTelemetryTables } from "@tangebricks/telemetry";
import { deleteOldCopies, type RunCutoffs } from "./old-run-data.ts";
import type { RunRecord, StepEvent, TelemetryWebhookPayload, TelemetryWsFrame } from "@tangebricks/telemetry";

export interface StudioApiEnv extends SignUpSettings {
  BLUEPRINT_DO: DurableObjectNamespace;
  STUDIO_DB: D1Like;
  /** Deploy environment switch; "production" refuses placeholder executors (story 0.9). */
  PX_ENVIRONMENT?: string;
  /** "fake" deploys to the in-memory Cloudflare fake (tests only; refused in production). Absent: the real Cloudflare client. */
  PX_DEPLOY_CLIENT?: string;
  /**
   * Story 11.2: the deploy kits, in Studio's own static assets (/__kits/<kitHash>/{manifest.json,kit.pack}, and
   * /__kits/current.json, this Studio's own kit, both written by `pnpm kit:build -- --assets`). With it, a real deploy
   * composes the Worker from a kit; with no kit installed it refuses with KITS_NOT_CONFIGURED.
   */
  KITS?: { fetch(request: Request): Promise<Response> };
  /** Story 11.2: "esbuild" uses the injected Node bundler (a dev fallback) even where kits are configured. */
  PX_DEPLOY_BUILDER?: string;
  /** Story 8.15: the hosted sandboxes, one Durable Object (SandboxDO) per project sandbox. Required unless PX_SANDBOX_PLATFORM=memory. */
  SANDBOX_DO?: DurableObjectNamespace;
  /** "memory" runs hosted sandboxes in one isolate's memory (tests and local harnesses only; refused outside test/development). */
  PX_SANDBOX_PLATFORM?: string;
  /** Comma-separated user ids of platform operators; only they may use `/api/admin/*` (story 16). */
  PX_PLATFORM_OPERATORS?: string;
  /** Story 16.10: set, nobody but operators can use Studio (closed.ts). */
  PX_STUDIO_CLOSED?: string;
  /** Comma-separated origins allowed to call with credentials (CORS, CSRF, WebSocket); unset = same origin only. */
  PX_ALLOWED_ORIGINS?: string;
  BETTER_AUTH_SECRET?: string;
  PX_VAULT_KEY?: string;
  PX_CONN_KEY?: string;
  /** Story 12.2: the VAPID public key (base64url, uncompressed P-256) push subscriptions are made with; unset = push off. */
  VAPID_PUBLIC_KEY?: string;
  /**
   * Story 12.3: the VAPID private key (base64url of the P-256 scalar). A secret, set with `wrangler secret put`: never in
   * wrangler.jsonc, the repo, a response, a log line or the web bundle. Read only by push/vapid-config.ts.
   */
  VAPID_PRIVATE_KEY?: string;
  /** Story 12.3: the contact subject push services see (mailto: or https:); a plain var. */
  VAPID_SUBJECT?: string;
  PX_TOKEN_KEK?: string;
  PX_TOKEN_KEK_VERSION?: string;
  PX_TOKEN_KEK_MAP?: Record<number, string>;
  /** Story 16.10: the key before the current one, while stored values are sealed again (root-keys.ts, docs/running-a-studio.md). */
  PX_VAULT_KEY_OLD?: string;
  PX_CONN_KEY_OLD?: string;
  PX_TOKEN_KEK_OLD?: string;
  /** Story 16.10: accepted beside the current one until every app is deployed again (project-signing.ts). */
  PX_TELEMETRY_SECRET_OLD?: string;
  PX_TELEMETRY_SECRET?: string;
  /** Story 0.21: per-bucket rate-limit overrides, JSON `{ "<bucket>": { "limit": n, "windowSeconds": n } }` (see @tangebricks/sdk rateLimit). */
  PX_RATE_LIMITS?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  __OAUTH_FETCHER?: typeof fetch;
  /** Story 16.6: this Studio's OAuth client at Cloudflare. Without both, people connect with a pasted API token only. */
  PX_CLOUDFLARE_OAUTH_CLIENT_ID?: string;
  PX_CLOUDFLARE_OAUTH_CLIENT_SECRET?: string;
}

export interface AuthorAttribution {
  type: "human" | "agent";
  id: string;
  client?: string;
  onBehalfOf?: string;
}

export interface ApplyOpsInput {
  project: string;
  orgId?: string;
  callerRole?: string;
  baseRevision?: number;
  author: AuthorAttribution;
  summary?: string;
  ops: unknown[];
  mode?: "apply" | "propose";
  proposalId?: string;
  /** AD-9: whether the project is live in production, for the risk stored on a new proposal (studio-api sets it). */
  liveProduction?: boolean;
  /** The project had no row when the caller was authorised: this write may take its name (project-claim.ts). */
  create?: boolean;
  /** Checks the change and keeps nothing of it. */
  dryRun?: boolean;
}

export interface AcceptProposalInput {
  project: string;
  orgId?: string;
  callerRole?: string;
  proposalId: string;
  opIds?: string[];
  reviewer: AuthorAttribution;
}

export interface RejectProposalInput {
  project: string;
  orgId?: string;
  callerRole?: string;
  proposalId: string;
  reason?: string;
  reviewer: AuthorAttribution;
}

export interface RevertInput {
  project: string;
  orgId?: string;
  callerRole?: string;
  targetRevision: number;
  baseRevision?: number;
  /** The revision an approval was given for: on any other one the revert is a conflict. */
  approvedRevision?: number;
  author: AuthorAttribution;
}

export interface ImportBundleInput {
  project: string;
  orgId?: string;
  callerRole?: string;
  bundle: unknown;
  author: AuthorAttribution;
  /** Absent: create or replace, whichever the project's state makes it. */
  mode?: "create" | "replace";
  /** As in ApplyOpsInput. */
  create?: boolean;
  dryRun?: boolean;
  /** The revision an approval was given for: on any other one the import is a conflict. */
  approvedRevision?: number;
}

/** The conflict of an approved change whose project has moved on since, or null. */
function approvedRevisionConflict(
  approvedRevision: number | undefined,
  current: { revision: number; state: BlueprintState },
): Extract<ApplyBatchOutcome, { status: 409 }> | null {
  if (approvedRevision === undefined || approvedRevision === current.revision) return null;
  return {
    ok: false,
    status: 409,
    error: {
      code: "CONFLICT",
      message: `This was approved for revision ${approvedRevision} and the project is now at revision ${current.revision}. Nothing was changed; ask for a new approval.`,
      baseRevision: approvedRevision,
      currentRevision: current.revision,
      conflicts: [],
      currentState: current.state,
      interveningOps: [],
    },
  };
}

export interface RevisionSummary {
  revision: number;
  parentRevision: number;
  rebasedFrom?: number;
  author: AuthorAttribution;
  summary: string;
  semanticHash: string;
  createdAt: string;
  opCount: number;
  ops?: Op[];
}

export interface RevisionHistoryPayload {
  project: string;
  revisions: RevisionSummary[];
  hasMore: boolean;
  nextBeforeRevision: number | null;
}

export interface SemanticDiffPayload {
  project: string;
  fromRevision: number;
  toRevision: number;
  fromSemanticHash: string;
  toSemanticHash: string;
  diff: SemanticDiff;
}

export interface PinnedNodeOutput {
  output: unknown;
  sourceRunId?: string | null;
  pinnedAt: string;
}

export interface ProjectStatePayload {
  project: string;
  orgId?: string;
  exists?: boolean;
  revision: number;
  parentRevision?: number;
  rebasedFrom?: number;
  revertedToRevision?: number;
  author?: AuthorAttribution;
  summary?: string;
  opCount?: number;
  state: BlueprintState;
  semanticHash: string;
  readiness: ReadinessResult;
  createdAt?: string;
  pinnedOutputs?: Record<string, Record<string, PinnedNodeOutput>>;
}

export interface SnapshotRecord {
  revision: number;
  state: BlueprintState;
  semanticHash: string;
  createdAt: string;
}

export interface ConflictDetail {
  opId: string;
  target: string;
  conflictingRevision: number;
  conflictingAuthor: AuthorAttribution;
}

export type InterveningOpRecord = Op & {
  revision: number;
  author: AuthorAttribution;
};

export interface ConflictErrorPayload {
  code: "CONFLICT";
  message: string;
  baseRevision: number;
  currentRevision: number;
  conflicts: ConflictDetail[];
  currentState: BlueprintState;
  interveningOps: InterveningOpRecord[];
  issues?: BlueprintValidationError[];
}

export type ApplyBatchOutcome =
  | {
      ok: true;
      status: 200;
      idempotent?: boolean;
      data: {
        project: string;
        revision: number;
        parentRevision: number;
        rebasedFrom?: number;
        author: AuthorAttribution;
        summary: string;
        state: BlueprintState;
        semanticHash: string;
        readiness: ReadinessResult;
        /** The change is committed, but its row in the project list could not be written. */
        notRecorded?: true;
        mode?: "apply" | "propose";
        status?: ProposalStatus;
        proposalId?: string;
        proposal?: ProposalRecord;
        diff?: SemanticDiff;
        proposedState?: BlueprintState;
        proposedReadiness?: ReadinessResult;
      };
    }
  | {
      ok: false;
      status: 409;
      error: ConflictErrorPayload;
    }
  | {
      ok: false;
      status: 404;
      error: { code: string; message: string };
    }
  | {
      ok: false;
      status: 422;
      error: {
        code: "VALIDATION_FAILED";
        message?: string;
        issues: BlueprintValidationError[];
      };
    };

/** Story 2.14: connected projects and their saved flip dates (see connected-projects.ts and migration 0007). */
const STUDIO_CONNECTED_PROJECTS_DDL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS connected_projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT NOT NULL, status_key_ciphertext TEXT NOT NULL, status_key_iv TEXT NOT NULL, status_key_hint TEXT NOT NULL, token_ref TEXT NOT NULL, dataset TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS connected_projects_org_idx ON connected_projects(org_id, created_at)",
  `CREATE TABLE IF NOT EXISTS connected_project_groups (project_id TEXT NOT NULL, "group" TEXT NOT NULL, handler TEXT NOT NULL CHECK (handler IN ('brick', 'shadow')), first_seen_at TEXT NOT NULL, PRIMARY KEY (project_id, "group", handler))`,
];

/**
 * A deleted project whose state (Blueprint DO, sandboxes, per-project rows) has not been purged yet (see
 * project-purge.ts and migration 0008). The row is removed once the purge succeeds.
 */
const STUDIO_PROJECT_PURGES_DDL =
  "CREATE TABLE IF NOT EXISTS studio_project_purges (project_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, requested_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)";

/**
 * Story fix/reused-project-slug-state: slugs left with project state by org deletes made before purges existed (rows
 * under a slug that has no projects row) get a purge marker, once per isolate and database. Migration 0009 did the same
 * once, over the audit log too. The marker makes the slug claimable only through project create, which purges it.
 */
const PROJECT_PURGE_BACKFILL_SOURCES: ReadonlyArray<{ table: string; column: string }> = [
  { table: "studio_secret_vault", column: "project_id" },
  { table: "studio_connections_metadata", column: "project_id" },
  { table: "studio_sandboxes", column: "project_id" },
  { table: "sandbox_deploys", column: "project_id" },
  { table: "project_environments", column: "project_id" },
  { table: "project_deployments", column: "project_id" },
  { table: "studio_builds", column: "project_id" },
  { table: "mcp_builds", column: "project" },
];
const projectPurgeMarkersBackfilled = new WeakSet<object>();

/** Returns whether every source has been read (now or earlier in this isolate). */
async function backfillProjectPurgeMarkersOnce(db: D1Like): Promise<boolean> {
  if (projectPurgeMarkersBackfilled.has(db)) return true;
  const nowIso = new Date().toISOString();
  const markFrom = ({ table, column }: { table: string; column: string }) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO studio_project_purges (project_id, org_id, requested_at)
         SELECT DISTINCT ${column}, 'unknown', ? FROM ${table} WHERE ${column} NOT IN (SELECT project_id FROM projects)`,
      )
      .bind(nowIso);
  try {
    await db.batch(PROJECT_PURGE_BACKFILL_SOURCES.map(markFrom));
    projectPurgeMarkersBackfilled.add(db);
    return true;
  } catch {
    // One source failed and the batch rolled back: read them one by one, so the others are still marked.
  }
  let done = true;
  for (const source of PROJECT_PURGE_BACKFILL_SOURCES) {
    try {
      await markFrom(source).run();
    } catch (error) {
      if (!isMissingTableError(error)) {
        done = false;
        console.error(`purge marker backfill from ${source.table} failed:`, error instanceof Error ? error.message : error);
      }
    }
  }
  if (done) projectPurgeMarkersBackfilled.add(db);
  return done;
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return /no such table/i.test(message);
}

export const STUDIO_API_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS "user" (
  "id" text NOT NULL PRIMARY KEY,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "emailVerified" integer NOT NULL DEFAULT 0,
  "image" text,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL
);

CREATE TABLE IF NOT EXISTS "session" (
  "id" text NOT NULL PRIMARY KEY,
  "expiresAt" date NOT NULL,
  "token" text NOT NULL UNIQUE,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS "account" (
  "id" text NOT NULL PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" date,
  "refreshTokenExpiresAt" date,
  "scope" text,
  "password" text,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL
);

CREATE TABLE IF NOT EXISTS "verification" (
  "id" text NOT NULL PRIMARY KEY,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expiresAt" date NOT NULL,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL
);

CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");
CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

CREATE TABLE IF NOT EXISTS studio_orgs (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_org_members (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'builder', 'viewer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS studio_mcp_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  scopes TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  project_id TEXT,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS studio_audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'org_default',
  current_revision INTEGER NOT NULL DEFAULT 0,
  semantic_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS studio_builds (
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  build_hash TEXT NOT NULL,
  semantic_hash TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  byte_count INTEGER NOT NULL,
  files_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, revision)
);

CREATE INDEX IF NOT EXISTS studio_builds_hash_idx ON studio_builds(project_id, build_hash);
CREATE INDEX IF NOT EXISTS studio_projects_org_idx ON projects(org_id);
CREATE INDEX IF NOT EXISTS studio_audit_log_org_idx ON studio_audit_log(org_id, created_at);

CREATE TABLE IF NOT EXISTS studio_secret_vault (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('api_key', 'webhook_secret', 'brick_secret')),
  label TEXT NOT NULL,
  app_or_brick TEXT NOT NULL,
  env_scope TEXT NOT NULL DEFAULT 'all',
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'valid',
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, ref)
);
CREATE INDEX IF NOT EXISTS studio_secret_vault_project_idx ON studio_secret_vault(project_id, org_id);

CREATE TABLE IF NOT EXISTS deploy_tokens (
  token_ref TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  token_last4 TEXT NOT NULL,
  scopes TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired')) DEFAULT 'active',
  ciphertext TEXT,
  iv TEXT,
  wrapped_dek TEXT,
  dek_iv TEXT,
  kek_version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_verified_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS deploy_tokens_org_idx ON deploy_tokens(org_id, status);

CREATE TABLE IF NOT EXISTS deploy_token_audit_log (
  audit_id TEXT PRIMARY KEY,
  token_ref TEXT NOT NULL,
  org_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  deploy_id TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deploy_token_audit_log_token_idx ON deploy_token_audit_log(token_ref, created_at);
CREATE INDEX IF NOT EXISTS deploy_token_audit_log_org_idx ON deploy_token_audit_log(org_id, created_at);

CREATE TABLE IF NOT EXISTS project_environments (
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')),
  target_type TEXT NOT NULL DEFAULT 'byoc',
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  token_ref TEXT NOT NULL,
  deployed_rev INTEGER,
  build_hash TEXT,
  code_hash TEXT,
  graph_hash TEXT,
  deployed_state_json TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, env_name)
);
CREATE INDEX IF NOT EXISTS project_environments_org_idx ON project_environments(org_id, token_ref);

CREATE TABLE IF NOT EXISTS project_deployments (
  deploy_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')),
  revision INTEGER NOT NULL,
  build_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  worker_url TEXT NOT NULL,
  version_id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_deployments_project_env_idx ON project_deployments(project_id, env_name, created_at);

CREATE TABLE IF NOT EXISTS builds (
  build_hash TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  semantic_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  catalog_version TEXT NOT NULL DEFAULT '1.0.0',
  bundle_code TEXT NOT NULL,
  bundle_sha256 TEXT NOT NULL,
  files_json TEXT NOT NULL,
  assemble_count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS builds_project_rev_idx ON builds(project_id, revision);

CREATE TABLE IF NOT EXISTS deployments (
  deploy_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')),
  revision INTEGER NOT NULL,
  build_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'succeeded',
  reused_cached_build INTEGER NOT NULL DEFAULT 0,
  live_without_redeploy INTEGER NOT NULL DEFAULT 0,
  no_changes INTEGER NOT NULL DEFAULT 0,
  rollback_from_deploy_id TEXT,
  worker_url TEXT NOT NULL,
  version_id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deployments_project_env_idx ON deployments(project_id, env_name, created_at);

CREATE TABLE IF NOT EXISTS deployment_steps (
  step_id TEXT PRIMARY KEY,
  deploy_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  step_order INTEGER NOT NULL,
  step_name TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_name TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS deployment_steps_deploy_idx ON deployment_steps(deploy_id, step_order);
CREATE INDEX IF NOT EXISTS deployment_steps_project_env_idx ON deployment_steps(project_id, env_name, created_at);
CREATE TABLE IF NOT EXISTS sandbox_deploys (
  deploy_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sandbox_id TEXT NOT NULL,
  env_name TEXT NOT NULL DEFAULT 'preview',
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  failed_at TEXT,
  duration_ms INTEGER,
  error_code TEXT,
  failed_step TEXT
);
CREATE INDEX IF NOT EXISTS sandbox_deploys_project_idx ON sandbox_deploys(project_id, started_at);
-- Story 8.12: the starter template a project's blueprint came from, so its first sandbox deploy can add sample rows.
CREATE TABLE IF NOT EXISTS studio_project_templates (
  project_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  revision INTEGER,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS onboarding_funnel_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  actor_id TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('wizard_opened', 'template_link_clicked', 'token_submitted', 'verification_failed', 'verification_succeeded', 'token_disconnected')),
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS onboarding_funnel_events_org_step_idx ON onboarding_funnel_events(org_id, step, created_at);

CREATE TABLE IF NOT EXISTS studio_onboarding_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT,
  actor_id TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN (
    'signup_completed',
    'project_created',
    'first_blueprint_edit',
    'first_test_step_run',
    'connect_cf_wizard_opened',
    'connect_cf_token_link_clicked',
    'connect_cf_token_submitted',
    'connect_cf_permission_check_failed',
    'connect_cf_verified',
    'first_preview_deploy_started',
    'first_preview_deploy_succeeded',
    'first_production_deploy_succeeded'
  )),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_onboarding_events_org_step_idx ON studio_onboarding_events(org_id, step, created_at);
CREATE INDEX IF NOT EXISTS studio_onboarding_events_actor_idx ON studio_onboarding_events(actor_id, step, created_at);

CREATE TABLE IF NOT EXISTS data_browser_audit_log (
  audit_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')),
  workspace_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('insert', 'update', 'delete')),
  actor TEXT NOT NULL,
  before_snapshot TEXT,
  after_snapshot TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS data_browser_audit_log_project_env_idx ON data_browser_audit_log(project_id, env_name, workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS studio_connections_metadata (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  app TEXT NOT NULL,
  auth_type TEXT NOT NULL,
  label TEXT NOT NULL,
  env_scope TEXT NOT NULL DEFAULT 'all',
  scopes_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'connected',
  expires_at TEXT,
  last_checked_at TEXT,
  key_hint TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, ref)
);
CREATE INDEX IF NOT EXISTS studio_connections_metadata_project_idx ON studio_connections_metadata(project_id, org_id);

CREATE TABLE IF NOT EXISTS studio_oauth_states (
  state TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  app TEXT NOT NULL,
  ref TEXT NOT NULL,
  label TEXT NOT NULL,
  env_scope TEXT NOT NULL DEFAULT 'preview',
  workspace_id TEXT NOT NULL DEFAULT 'default',
  code_verifier TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  redirect_uri TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  client_id TEXT
);

CREATE TABLE IF NOT EXISTS cloudflare_sign_ins (
  state_hash TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT,
  replace_token_ref TEXT,
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_oauth_clients (
  org_id TEXT NOT NULL,
  app TEXT NOT NULL,
  client_id TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, app)
);

CREATE TABLE IF NOT EXISTS studio_connection_requests (
  request_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  app TEXT NOT NULL,
  reason TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  suggested_ref TEXT NOT NULL,
  connect_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_user_consent',
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS studio_connection_requests_project_idx ON studio_connection_requests(project_id, status);

CREATE TABLE IF NOT EXISTS px_connections (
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
  saved_for TEXT,
  PRIMARY KEY (project_id, ref)
);
CREATE INDEX IF NOT EXISTS idx_px_connections_project_app ON px_connections(project_id, app, status);

CREATE TABLE IF NOT EXISTS studio_audit_logs (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  org_id TEXT NOT NULL,
  project_id TEXT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'succeeded',
  target_ref TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  details_json TEXT,
  ip_hash TEXT NOT NULL DEFAULT 'sha256:local',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_audit_logs_org_idx ON studio_audit_logs(org_id, ts DESC);
CREATE INDEX IF NOT EXISTS studio_audit_logs_project_idx ON studio_audit_logs(project_id, ts DESC);
CREATE INDEX IF NOT EXISTS studio_audit_logs_actor_idx ON studio_audit_logs(actor_id, ts DESC);

CREATE TABLE IF NOT EXISTS project_retention_settings (
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  env_name TEXT NOT NULL DEFAULT 'default' CHECK (env_name IN ('default', 'preview', 'production')),
  run_retention_days INTEGER NOT NULL DEFAULT 14 CHECK (run_retention_days >= 1 AND run_retention_days <= 90),
  telemetry_retention_days INTEGER NOT NULL DEFAULT 7 CHECK (telemetry_retention_days >= 1 AND telemetry_retention_days <= 30),
  capture_step_io_in_prod INTEGER NOT NULL DEFAULT 1,
  additional_redact_keys_json TEXT NOT NULL DEFAULT '[]',
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, env_name)
);
CREATE INDEX IF NOT EXISTS project_retention_settings_org_idx ON project_retention_settings(org_id, project_id);

CREATE TABLE IF NOT EXISTS studio_beta_cohort_partners (
  org_id TEXT PRIMARY KEY,
  cohort_id TEXT NOT NULL DEFAULT 'cohort-1',
  org_name TEXT NOT NULL,
  org_slug TEXT NOT NULL,
  partner_type TEXT NOT NULL CHECK (partner_type IN ('agency', 'mcp-first-dev', 'solo-founder')),
  owner_email TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  invite_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioned',
  deployed_integration_workflows INTEGER NOT NULL DEFAULT 0,
  mean_time_to_locate_failing_node_sec REAL,
  weekly_active_sessions_w4 INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_beta_cohort_partners_cohort_idx ON studio_beta_cohort_partners(cohort_id, partner_type);

CREATE TABLE IF NOT EXISTS studio_sandboxes (
  sandbox_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL DEFAULT 'org_default',
  dispatch_namespace TEXT NOT NULL DEFAULT 'px-sandboxes',
  build_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  deployed_rev INTEGER NOT NULL DEFAULT 0,
  preview_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'promoted', 'destroyed')),
  daily_requests_used INTEGER NOT NULL DEFAULT 0,
  d1_rows_used INTEGER NOT NULL DEFAULT 0,
  d1_bytes_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  destroyed_at TEXT
);
CREATE INDEX IF NOT EXISTS studio_sandboxes_project_idx ON studio_sandboxes(project_id, status);
CREATE INDEX IF NOT EXISTS studio_sandboxes_expires_idx ON studio_sandboxes(status, expires_at);
${PX_TELEMETRY_MIGRATION_SQL}
${STUDIO_CONNECTED_PROJECTS_DDL.map((sql) => `${sql};`).join("\n")}
`;

/** AD-V8: approval requests for destructive actions an MCP agent asks for (see approvals.ts and migration 0006). */
const STUDIO_APPROVAL_REQUESTS_DDL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS studio_approval_requests (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, action TEXT NOT NULL, env TEXT NOT NULL DEFAULT '', target TEXT NOT NULL DEFAULT '', blueprint_rev INTEGER NOT NULL, plan_fingerprint TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'consumed')), requested_by_token TEXT NOT NULL, decided_by_user TEXT, summary_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, decided_at TEXT, consumed_at TEXT, expires_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS studio_approval_requests_project_idx ON studio_approval_requests(org_id, project_id, status, created_at)",
];

/**
 * Story 8.10: the step times, added to deployment_steps tables created before they existed (nullable, so old rows read as
 * null). Tables created now already have them. A database is marked done (per isolate) only when every column was added or
 * found there already; any other error leaves it unmarked, so the next request tries again.
 */
const SANDBOX_DEPLOY_TIMING_COLUMNS: readonly AddedColumn[] = [
  { table: "deployment_steps", column: "started_at", type: "TEXT" },
  { table: "deployment_steps", column: "finished_at", type: "TEXT" },
  { table: "deployment_steps", column: "duration_ms", type: "INTEGER" },
];
const sandboxDeployTimingColumnsAdded = new WeakSet<object>();

/** Returns whether the columns are there. Exported for its test only. */
export async function addSandboxDeployTimingColumnsOnce(db: D1Like): Promise<boolean> {
  if (sandboxDeployTimingColumnsAdded.has(db)) return true;
  if (!(await addMissingColumns(db, SANDBOX_DEPLOY_TIMING_COLUMNS))) return false;
  sandboxDeployTimingColumnsAdded.add(db);
  return true;
}

/** Story 8.2 (AD-9): the plain summary and risk stored on each proposal, added to proposals tables created before them. */
const PROPOSAL_DESCRIPTION_COLUMNS: readonly string[] = [
  "ALTER TABLE proposals ADD COLUMN plain_summary_json TEXT",
  "ALTER TABLE proposals ADD COLUMN risk_json TEXT",
];

/** A stored JSON column, or null when it is empty or does not parse (an old row is then described on read). */
function parseStoredJson<T>(text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function isMissingColumnError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return /no such column|has no column named/i.test(message);
}

function isDuplicateColumnError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return /duplicate column/i.test(message);
}

/** Story 11.15: the close code a socket gets when its member is removed or its token revoked (application range, "forbidden"). */
export const MEMBER_REMOVED_CLOSE_CODE = ACCESS_ENDED_CLOSE_CODE;

/**
 * Columns added after their table first shipped, for databases made before them (their migrations are no-ops, see 0011).
 * Null in an old row means: `studio_mcp_tokens.project_id` an org-wide token, refused since story 0.15; `issued_at` falls
 * back to `created_at` (11.16); `display_name` none, the slug is shown (11.17).
 * `last_used_at` is 11.12, `last_check_json` a deploy token's last Re-check (11.3), `authorized_at` the last provider
 * sign-in (11.10), `pending_at` a token saved while it lacks a permission (11.11). `unique_id` is what a project's secrets are
 * derived for (14.37, project-signing.ts): null until first use in a project an older Studio made. `client_id` is the OAuth
 * client a sign-in began with (14.41).
 */
const STUDIO_ADDED_COLUMNS: readonly AddedColumn[] = [
  { table: "px_connections", column: "saved_for", type: "TEXT" },
  { table: "projects", column: "org_id", type: "TEXT NOT NULL DEFAULT 'org_default'" },
  { table: "deployments", column: "rollback_from_deploy_id", type: "TEXT" },
  { table: "studio_mcp_tokens", column: "project_id", type: "TEXT" },
  { table: "studio_mcp_tokens", column: "last_used_at", type: "TEXT" },
  { table: "deploy_tokens", column: "last_check_json", type: "TEXT" },
  { table: "studio_connections_metadata", column: "authorized_at", type: "TEXT" },
  { table: "studio_org_invites", column: "issued_at", type: "TEXT" },
  { table: "deploy_tokens", column: "pending_at", type: "TEXT" },
  { table: "projects", column: "display_name", type: "TEXT" },
  { table: "projects", column: "unique_id", type: "TEXT" },
  { table: "studio_oauth_states", column: "client_id", type: "TEXT" },
  // Story 16.6: a Cloudflare sign-in (auth_kind 'oauth'; null is a pasted token), see migration 0026.
  { table: "deploy_tokens", column: "auth_kind", type: "TEXT" },
  { table: "deploy_tokens", column: "oauth_client_id", type: "TEXT" },
  { table: "deploy_tokens", column: "oauth_expires_at", type: "TEXT" },
  { table: "deploy_tokens", column: "oauth_lock", type: "TEXT" },
  { table: "deploy_tokens", column: "oauth_lock_until", type: "TEXT" },
  { table: "deploy_tokens", column: "oauth_choice_json", type: "TEXT" },
];

/**
 * Creates or completes Studio's tables. Safe to call from every route: when the database still has the schema it had after
 * this isolate's last complete step, that is one small read, once per request (story 16.2, studio-schema-check.ts). A new
 * database, or one with a part missing, gets the whole step.
 */
export async function ensureStudioD1Schema(db: D1Like): Promise<void> {
  if (await isStudioSchemaCurrent(db)) return;
  await db.batch([
    db.prepare(
      'CREATE TABLE IF NOT EXISTS "user" ("id" text NOT NULL PRIMARY KEY, "name" text NOT NULL, "email" text NOT NULL UNIQUE, "emailVerified" integer NOT NULL DEFAULT 0, "image" text, "createdAt" date NOT NULL, "updatedAt" date NOT NULL)',
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS "session" ("id" text NOT NULL PRIMARY KEY, "expiresAt" date NOT NULL, "token" text NOT NULL UNIQUE, "createdAt" date NOT NULL, "updatedAt" date NOT NULL, "ipAddress" text, "userAgent" text, "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE)',
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS "account" ("id" text NOT NULL PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL, "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date NOT NULL, "updatedAt" date NOT NULL)',
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS "verification" ("id" text NOT NULL PRIMARY KEY, "identifier" text NOT NULL, "value" text NOT NULL, "expiresAt" date NOT NULL, "createdAt" date NOT NULL, "updatedAt" date NOT NULL)',
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId")'),
    db.prepare('CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId")'),
    ...providerLinkStatements(db),
    db.prepare('CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier")'),
    db.prepare("CREATE TABLE IF NOT EXISTS studio_orgs (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_org_members (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'builder', 'viewer')), created_at TEXT NOT NULL, PRIMARY KEY (org_id, user_id))",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_mcp_tokens (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, client_name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, scopes TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL, project_id TEXT, last_used_at TEXT)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_audit_log (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, details_json TEXT, created_at TEXT NOT NULL)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS projects (project_id TEXT PRIMARY KEY, org_id TEXT NOT NULL DEFAULT 'org_default', current_revision INTEGER NOT NULL DEFAULT 0, semantic_hash TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_builds (project_id TEXT NOT NULL, revision INTEGER NOT NULL, build_hash TEXT NOT NULL, semantic_hash TEXT NOT NULL, file_count INTEGER NOT NULL, byte_count INTEGER NOT NULL, files_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (project_id, revision))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_builds_hash_idx ON studio_builds(project_id, build_hash)"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_projects_org_idx ON projects(org_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_audit_log_org_idx ON studio_audit_log(org_id, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_secret_vault (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('api_key', 'webhook_secret', 'brick_secret')), label TEXT NOT NULL, app_or_brick TEXT NOT NULL, env_scope TEXT NOT NULL DEFAULT 'all', ciphertext_b64 TEXT NOT NULL, iv_b64 TEXT NOT NULL, key_hint TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'valid', created_by TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, ref))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_secret_vault_project_idx ON studio_secret_vault(project_id, org_id)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS deploy_tokens (token_ref TEXT PRIMARY KEY, org_id TEXT NOT NULL, account_id TEXT NOT NULL, account_name TEXT NOT NULL, token_last4 TEXT NOT NULL, scopes TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired')) DEFAULT 'active', ciphertext TEXT, iv TEXT, wrapped_dek TEXT, dek_iv TEXT, kek_version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_verified_at TEXT, revoked_at TEXT)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS deploy_tokens_org_idx ON deploy_tokens(org_id, status)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS deploy_token_audit_log (audit_id TEXT PRIMARY KEY, token_ref TEXT NOT NULL, org_id TEXT NOT NULL, actor TEXT NOT NULL, deploy_id TEXT NOT NULL, action TEXT NOT NULL, created_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS deploy_token_audit_log_token_idx ON deploy_token_audit_log(token_ref, created_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS deploy_token_audit_log_org_idx ON deploy_token_audit_log(org_id, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS project_environments (project_id TEXT NOT NULL, org_id TEXT NOT NULL, env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')), target_type TEXT NOT NULL DEFAULT 'byoc', account_id TEXT NOT NULL, account_name TEXT NOT NULL, token_ref TEXT NOT NULL, deployed_rev INTEGER, build_hash TEXT, code_hash TEXT, graph_hash TEXT, deployed_state_json TEXT, status TEXT NOT NULL DEFAULT 'connected', updated_at TEXT NOT NULL, PRIMARY KEY (project_id, env_name))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS project_environments_org_idx ON project_environments(org_id, token_ref)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS project_deployments (deploy_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, org_id TEXT NOT NULL, env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')), revision INTEGER NOT NULL, build_hash TEXT NOT NULL, code_hash TEXT NOT NULL, graph_hash TEXT NOT NULL, action TEXT NOT NULL, worker_url TEXT NOT NULL, version_id TEXT NOT NULL, database_id TEXT NOT NULL, actor_id TEXT NOT NULL, state_json TEXT NOT NULL, created_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS project_deployments_project_env_idx ON project_deployments(project_id, env_name, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS builds (build_hash TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, semantic_hash TEXT NOT NULL, code_hash TEXT NOT NULL, graph_hash TEXT NOT NULL, catalog_version TEXT NOT NULL DEFAULT '1.0.0', bundle_code TEXT NOT NULL, bundle_sha256 TEXT NOT NULL, files_json TEXT NOT NULL, assemble_count INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS builds_project_rev_idx ON builds(project_id, revision)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS deployments (deploy_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, org_id TEXT NOT NULL, env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')), revision INTEGER NOT NULL, build_hash TEXT NOT NULL, code_hash TEXT NOT NULL, graph_hash TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'succeeded', reused_cached_build INTEGER NOT NULL DEFAULT 0, live_without_redeploy INTEGER NOT NULL DEFAULT 0, no_changes INTEGER NOT NULL DEFAULT 0, rollback_from_deploy_id TEXT, worker_url TEXT NOT NULL, version_id TEXT NOT NULL, database_id TEXT NOT NULL, actor_id TEXT NOT NULL, state_json TEXT NOT NULL, created_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS deployments_project_env_idx ON deployments(project_id, env_name, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS deployment_steps (step_id TEXT PRIMARY KEY, deploy_id TEXT NOT NULL, project_id TEXT NOT NULL, env_name TEXT NOT NULL, step_order INTEGER NOT NULL, step_name TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_name TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, duration_ms INTEGER)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS deployment_steps_deploy_idx ON deployment_steps(deploy_id, step_order)"),
    db.prepare("CREATE INDEX IF NOT EXISTS deployment_steps_project_env_idx ON deployment_steps(project_id, env_name, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS sandbox_deploys (deploy_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, env_name TEXT NOT NULL DEFAULT 'preview', status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')), started_at TEXT NOT NULL, finished_at TEXT, failed_at TEXT, duration_ms INTEGER, error_code TEXT, failed_step TEXT)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS sandbox_deploys_project_idx ON sandbox_deploys(project_id, started_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_project_templates (project_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, template_id TEXT NOT NULL, revision INTEGER, applied_at TEXT NOT NULL)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS onboarding_funnel_events (event_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT, actor_id TEXT NOT NULL, step TEXT NOT NULL CHECK (step IN ('wizard_opened', 'template_link_clicked', 'token_submitted', 'verification_failed', 'verification_succeeded', 'token_disconnected')), metadata_json TEXT, created_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS onboarding_funnel_events_org_step_idx ON onboarding_funnel_events(org_id, step, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_onboarding_events (event_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT, actor_id TEXT NOT NULL, step TEXT NOT NULL CHECK (step IN ('signup_completed', 'project_created', 'first_blueprint_edit', 'first_test_step_run', 'connect_cf_wizard_opened', 'connect_cf_token_link_clicked', 'connect_cf_token_submitted', 'connect_cf_permission_check_failed', 'connect_cf_verified', 'first_preview_deploy_started', 'first_preview_deploy_succeeded', 'first_production_deploy_succeeded')), metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_onboarding_events_org_step_idx ON studio_onboarding_events(org_id, step, created_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_onboarding_events_project_step_idx ON studio_onboarding_events(project_id, step, created_at)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS data_browser_audit_log (audit_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, env_name TEXT NOT NULL CHECK (env_name IN ('preview', 'production')), workspace_id TEXT NOT NULL, table_name TEXT NOT NULL, row_id TEXT NOT NULL, operation TEXT NOT NULL CHECK (operation IN ('insert', 'update', 'delete')), actor TEXT NOT NULL, before_snapshot TEXT, after_snapshot TEXT, created_at TEXT NOT NULL)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS data_browser_audit_log_project_env_idx ON data_browser_audit_log(project_id, env_name, workspace_id, created_at DESC)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS mcp_files (project TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (project, path))",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS mcp_builds (project TEXT PRIMARY KEY, project_hash TEXT NOT NULL, file_count INTEGER NOT NULL, byte_count INTEGER NOT NULL, built_at TEXT NOT NULL DEFAULT (datetime('now')))",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_connections_metadata (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, ref TEXT NOT NULL, app TEXT NOT NULL, auth_type TEXT NOT NULL, label TEXT NOT NULL, env_scope TEXT NOT NULL DEFAULT 'all', scopes_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'connected', expires_at TEXT, last_checked_at TEXT, key_hint TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, ref))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_connections_metadata_project_idx ON studio_connections_metadata(project_id, org_id)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_oauth_states (state TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, app TEXT NOT NULL, ref TEXT NOT NULL, label TEXT NOT NULL, env_scope TEXT NOT NULL DEFAULT 'preview', workspace_id TEXT NOT NULL DEFAULT 'default', code_verifier TEXT NOT NULL, code_challenge TEXT NOT NULL, scopes_json TEXT NOT NULL DEFAULT '[]', redirect_uri TEXT NOT NULL, created_by TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, client_id TEXT)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS cloudflare_sign_ins (state_hash TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL, project_id TEXT, replace_token_ref TEXT, code_verifier TEXT NOT NULL, redirect_uri TEXT NOT NULL, client_id TEXT NOT NULL, expires_at TEXT NOT NULL)",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_oauth_clients (org_id TEXT NOT NULL, app TEXT NOT NULL, client_id TEXT NOT NULL, ciphertext_b64 TEXT NOT NULL, iv_b64 TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, app))",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_connection_requests (request_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, app TEXT NOT NULL, reason TEXT NOT NULL, scopes_json TEXT NOT NULL DEFAULT '[]', suggested_ref TEXT NOT NULL, connect_url TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending_user_consent', requested_by TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_connection_requests_project_idx ON studio_connection_requests(project_id, status)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS px_connections (ref TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT 'default', env_name TEXT NOT NULL DEFAULT 'preview', workspace_id TEXT NOT NULL DEFAULT 'default', app TEXT NOT NULL, auth_type TEXT NOT NULL DEFAULT 'apiKey', label TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', ciphertext_b64 TEXT NOT NULL, iv_b64 TEXT NOT NULL, key_hint TEXT NOT NULL DEFAULT '••••', status TEXT NOT NULL DEFAULT 'connected', expires_at INTEGER, refresh_lock_until INTEGER, last_checked_at TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')), saved_for TEXT, PRIMARY KEY (project_id, ref))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_px_connections_project_app ON px_connections(project_id, app, status)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_audit_logs (id TEXT PRIMARY KEY, ts TEXT NOT NULL, org_id TEXT NOT NULL, project_id TEXT, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'succeeded', target_ref TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', details_json TEXT, ip_hash TEXT NOT NULL DEFAULT 'sha256:local', created_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_audit_logs_org_idx ON studio_audit_logs(org_id, ts DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_audit_logs_project_idx ON studio_audit_logs(project_id, ts DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_audit_logs_actor_idx ON studio_audit_logs(actor_id, ts DESC)"), // Story 16.8: what one person did
    db.prepare(
      "CREATE TRIGGER IF NOT EXISTS trg_studio_audit_logs_no_delete BEFORE DELETE ON studio_audit_logs BEGIN SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE: UPDATE and DELETE are forbidden on studio_audit_logs'); END",
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS project_retention_settings (project_id TEXT NOT NULL, org_id TEXT NOT NULL, env_name TEXT NOT NULL DEFAULT 'default' CHECK (env_name IN ('default', 'preview', 'production')), run_retention_days INTEGER NOT NULL DEFAULT 14 CHECK (run_retention_days >= 1 AND run_retention_days <= 90), telemetry_retention_days INTEGER NOT NULL DEFAULT 7 CHECK (telemetry_retention_days >= 1 AND telemetry_retention_days <= 30), capture_step_io_in_prod INTEGER NOT NULL DEFAULT 1, additional_redact_keys_json TEXT NOT NULL DEFAULT '[]', updated_by TEXT NOT NULL DEFAULT 'system', updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (project_id, env_name))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS project_retention_settings_org_idx ON project_retention_settings(org_id, project_id)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_beta_cohort_partners (org_id TEXT PRIMARY KEY, cohort_id TEXT NOT NULL DEFAULT 'cohort-1', org_name TEXT NOT NULL, org_slug TEXT NOT NULL, partner_type TEXT NOT NULL CHECK (partner_type IN ('agency', 'mcp-first-dev', 'solo-founder')), owner_email TEXT NOT NULL, owner_user_id TEXT NOT NULL, invite_token TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'provisioned', deployed_integration_workflows INTEGER NOT NULL DEFAULT 0, mean_time_to_locate_failing_node_sec REAL, weekly_active_sessions_w4 INTEGER NOT NULL DEFAULT 0, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_beta_cohort_partners_cohort_idx ON studio_beta_cohort_partners(cohort_id, partner_type)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_sandboxes (sandbox_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, org_id TEXT NOT NULL DEFAULT 'org_default', dispatch_namespace TEXT NOT NULL DEFAULT 'px-sandboxes', build_hash TEXT NOT NULL, code_hash TEXT NOT NULL, graph_hash TEXT NOT NULL, deployed_rev INTEGER NOT NULL DEFAULT 0, preview_url TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'promoted', 'destroyed')), daily_requests_used INTEGER NOT NULL DEFAULT 0, d1_rows_used INTEGER NOT NULL DEFAULT 0, d1_bytes_used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, destroyed_at TEXT)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_sandboxes_project_idx ON studio_sandboxes(project_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_sandboxes_expires_idx ON studio_sandboxes(status, expires_at)"),
    ...STUDIO_APPROVAL_REQUESTS_DDL.map((sql) => db.prepare(sql)),
    ...STUDIO_CONNECTED_PROJECTS_DDL.map((sql) => db.prepare(sql)),
    db.prepare(STUDIO_PROJECT_PURGES_DDL),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_audit_log_project_idx ON studio_audit_log(project_id, org_id)"),
  ]);
  let complete = true;
  // Story 11.16: in-app invites to an organization (migration 0014 is a no-op; the table is made here). An invite is
  // pending until the invited person accepts or declines it, an owner or admin cancels it, or it expires. At most one
  // pending invite per org and email.
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_org_invites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'builder', 'viewer')), invited_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')), created_at TEXT NOT NULL, expires_at TEXT NOT NULL, responded_at TEXT, responded_by TEXT, issued_at TEXT)",
    ),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS studio_org_invites_pending_idx ON studio_org_invites(org_id, email) WHERE status = 'pending'"),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_org_invites_email_idx ON studio_org_invites(email, status)"),
    // Story 12.2: web push subscriptions, one row per device and org (migration 0017 is a no-op; the table is made here).
    // Keyed by the org and the endpoint's sha256 (endpoint_hash); the sender (12.7) reads it.
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, org_id TEXT NOT NULL, endpoint TEXT NOT NULL, endpoint_hash TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, device_label TEXT, vapid_key_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, last_success_at TEXT, failure_count INTEGER NOT NULL DEFAULT 0, expires_at TEXT, UNIQUE (org_id, endpoint_hash))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_push_subscriptions_member_idx ON studio_push_subscriptions(org_id, user_id, last_seen_at)"),
    // Story 12.7: each device's last push per project, for the one-push-per-minute coalescing (migration 0018 is a no-op).
    db.prepare(
      "CREATE TABLE IF NOT EXISTS studio_push_sends (subscription_id TEXT NOT NULL, project_id TEXT NOT NULL, sent_at TEXT NOT NULL, PRIMARY KEY (subscription_id, project_id))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS studio_push_sends_project_idx ON studio_push_sends(project_id, sent_at)"),
    ...signUpStatements(db),
    ...termsStatements(db),
    ...environmentClaimStatements(db),
  ]);
  // Columns that older databases lack (studio-schema-check.ts); a failure is logged and tried again on the next request.
  if (!(await addMissingColumns(db, STUDIO_ADDED_COLUMNS))) complete = false;
  if (!(await addSandboxDeployTimingColumnsOnce(db))) complete = false;
  // Story 0.21: the shared rate limiter's counters for the custom login and signup (hashed keys only, no workspace).
  // A failure is logged, not thrown: the limiter then fails closed with 503 RATE_LIMIT_UNAVAILABLE on auth routes.
  await applyMigration(db, PX_RATE_LIMITS_DDL).catch((error: unknown) => {
    complete = false;
    console.error("px_rate_limits schema step failed:", error instanceof Error ? error.message : error);
  });
  // Story 0.14: session tokens are stored as sha256 digests. Rows written before that still hold the raw token; this
  // guarded step rewrites them to their digest once per isolate (a full scan, so not on every call); a legacy row that
  // appears later is rewritten on first use by the hashed-session adapter. Either way its holder stays signed in.
  await hashLegacySessionTokensOnce(db);
  await ensureTelemetryTables(db);
  if (!(await backfillProjectPurgeMarkersOnce(db))) complete = false;
  await ensureDeletionGuards(db); // Story 16.8: last, it puts a trigger on the tables above.
  // Story 16.2: remembered for this isolate only when nothing above was left undone.
  if (complete) await rememberStudioSchema(db);
}

function summarizeOp(op: Op): string {
  switch (op.type) {
    case "enable_brick":
      return `enable brick ${op.brickId}`;
    case "configure_brick":
      return `configure brick ${op.brickId}`;
    case "remove_brick":
      return `remove brick ${op.brickId}`;
    case "set_identity":
      return `set identity to ${op.identity}`;
    case "add_entity":
      return `add entity ${op.entity.name}`;
    case "update_entity":
      return `update entity ${op.entity.name}`;
    case "remove_entity":
      return `remove entity ${op.name}`;
    case "add_workflow":
      return `add workflow ${op.workflow.id}`;
    case "remove_workflow":
      return `remove workflow ${op.workflowId}`;
    case "rename_workflow":
      return `rename workflow ${op.workflowId} to ${op.name.trim()}`;
    case "set_workflow_trigger":
      return op.trigger === null && op.step === null
        ? `remove the trigger of workflow ${op.workflowId}`
        : `set the trigger of workflow ${op.workflowId} to ${triggerKindOf(op.trigger)}`;
    case "add_node":
      return `add node ${op.node.id} in ${op.workflowId}`;
    case "update_node":
      return `update node ${op.nodeId} in ${op.workflowId}`;
    case "remove_node":
      return `remove node ${op.nodeId} in ${op.workflowId}`;
    case "connect_edges":
      return `connect ${op.edges.length} edge(s) in ${op.workflowId}`;
    case "disconnect_edge":
      return `disconnect edge ${op.edgeId} in ${op.workflowId}`;
    case "bind_secret_ref":
      return `bind secret ${op.secretName} on ${op.targetKind}:${op.targetId}`;
    case "unbind_secret_ref":
      return `unbind secret ${op.secretName} on ${op.targetKind}:${op.targetId}`;
    case "set_metadata":
      return "update blueprint metadata";
    case "set_assets":
      return `set ${Object.keys(op.assets).length} static asset(s)`;
    case "set_integration":
      return op.integration ? `import API ${op.app}` : `remove imported API ${op.app}`;
  }
}

/** Story 6.13: sets `acknowledgedBy` on every set_integration op that adds an integration (copies; the input is unchanged). */
function stampIntegrationApprover<T>(ops: readonly T[], approver: string): T[] {
  return ops.map((op) => {
    const candidate = op as { type?: unknown; integration?: unknown };
    if (candidate.type !== "set_integration" || typeof candidate.integration !== "object" || candidate.integration === null) return op;
    return { ...op, integration: { ...(candidate.integration as Record<string, unknown>), acknowledgedBy: approver.slice(0, 200) } } as T;
  });
}

export function generateBatchSummary(ops: Op[]): string {
  if (ops.length === 0) return "empty operation batch";
  if (ops.length === 1) return summarizeOp(ops[0]!);
  return `${summarizeOp(ops[0]!)} (+${ops.length - 1} more)`;
}

/** Story 8.3: how long after an approval expired its `expired` event may still be sent (a late alarm's grace). */
const APPROVAL_EXPIRY_GRACE_MS = 24 * 60 * 60 * 1000;

/** Story 8.3 review fix 4: where the alarm counts its failed runs in a row (reset by a run that succeeds). */
const ALARM_FAILURES_KEY = "approval_expiry_alarm_failures";
const ALARM_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

/** How long the alarm waits after its `failures`-th failure in a row: 1 min, 5 min, 15 min, then hourly. */
export function alarmRetryDelayMs(failures: number): number {
  const index = Math.min(Math.max(1, Math.floor(failures)), ALARM_RETRY_DELAYS_MS.length) - 1;
  return ALARM_RETRY_DELAYS_MS[index]!;
}

/** Story 8.3: an approval row as the expiry sweep reads it from STUDIO_DB. */
interface ExpiringApprovalRow {
  id: string;
  project_id: string;
  action: string;
  env: string;
  target: string;
  summary_json: string;
  expires_at: string;
}

/** What the check after a restore asks (restore-check.ts). `holds`: whether there is a project in the object at all. */
export interface BlueprintHead {
  holds: boolean;
  orgId: string | null;
  revision: number;
  semanticHash: string | null;
}

export class BlueprintDO extends DurableObjectBase<StudioApiEnv> implements InboxSocketTarget {
  private tablesInitialized = false;
  /** Story 8.2: whether the proposals table has plain_summary_json and risk_json (false until an ALTER confirms it). */
  private proposalColumnsReady = false;

  /** Story 12.7: web push for new Inbox items, run in the background (push/send.ts). */
  public readonly inboxPusher: InboxPusher;

  constructor(ctx: DurableObjectState, env: StudioApiEnv) {
    super(ctx, env);
    // Not for an object that was never used: it gets its tables from the first call that is more than a look (`head`).
    if (this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'").toArray().length > 0) this.ensureTables();
    this.inboxPusher = new InboxPusher(
      () => ({ db: this.env.STUDIO_DB, env: this.env, fetch: (url, init) => fetch(url, init), proposalAgent: (id) => this.proposalAgentName(id) }),
      // A DO keeps running a started promise after it answers; waitUntil (where the runtime has it) says so explicitly.
      (promise) => (this.ctx as unknown as { waitUntil?: (p: Promise<unknown>) => void }).waitUntil?.(promise),
    );
  }

  /** Story 12.7 (AD-8): each delivered inbox frame; a created item's push starts here and never holds the caller. */
  public inboxFrameSent(frame: InboxFrame): void {
    this.inboxPusher.frameSent(frame);
  }

  /** Story 12.7: the agent's name (its MCP client name) on a proposal an agent made, or null. */
  private proposalAgentName(proposalId: string): string | null {
    const row = this.ctx.storage.sql.exec("SELECT actor_json FROM proposals WHERE proposal_id = ? LIMIT 1", proposalId).toArray()[0] as
      { actor_json?: unknown } | undefined;
    try {
      const actor = JSON.parse(String(row?.actor_json ?? "null")) as { type?: unknown; client?: unknown } | null;
      return actor?.type === "agent" && typeof actor.client === "string" ? actor.client : null;
    } catch {
      return null;
    }
  }

  public ensureTables(): void {
    if (this.tablesInitialized) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS project_meta (
        project_id TEXT PRIMARY KEY,
        org_id TEXT,
        current_revision INTEGER NOT NULL,
        current_state TEXT NOT NULL,
        semantic_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revisions (
        revision INTEGER PRIMARY KEY,
        parent_revision INTEGER NOT NULL,
        rebased_from INTEGER,
        author_type TEXT NOT NULL,
        author_id TEXT NOT NULL,
        author_client TEXT,
        author_on_behalf_of TEXT,
        summary TEXT NOT NULL,
        ops_json TEXT NOT NULL,
        inverse_ops_json TEXT NOT NULL,
        semantic_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        revision INTEGER PRIMARY KEY,
        state_json TEXT NOT NULL,
        semantic_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS committed_ops (
        op_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry_runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        trigger_type TEXT NOT NULL DEFAULT 'manual',
        workspace_id TEXT NOT NULL DEFAULT 'ws_default',
        status TEXT NOT NULL,
        duration_ms REAL NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0,
        retry_of_run_id TEXT,
        error_stack TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE TABLE IF NOT EXISTS telemetry_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        duration_ms REAL NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0,
        input_preview TEXT NOT NULL DEFAULT '{}',
        output_preview TEXT NOT NULL DEFAULT '{}',
        error_stack TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pinned_outputs (
        workflow_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        output_json TEXT NOT NULL,
        source_run_id TEXT,
        pinned_at TEXT NOT NULL,
        PRIMARY KEY (workflow_id, node_id)
      );

      CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        base_rev INTEGER NOT NULL,
        actor_json TEXT NOT NULL,
        ops_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        diff_json TEXT NOT NULL,
        proposed_state_json TEXT NOT NULL,
        proposed_readiness_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        reviewed_at TEXT,
        reviewed_by TEXT,
        rejection_reason TEXT,
        accepted_rev INTEGER,
        accepted_op_ids_json TEXT,
        plain_summary_json TEXT,
        risk_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_proposals_project_created
        ON proposals(project, created_at DESC);
    `);
    try {
      this.ctx.storage.sql.exec("ALTER TABLE revisions ADD COLUMN author_on_behalf_of TEXT");
    } catch {
      // Column already exists
    }
    try {
      this.ctx.storage.sql.exec("ALTER TABLE project_meta ADD COLUMN org_id TEXT");
    } catch {
      // Column already exists
    }
    // Story 16.9: the clean-up looks for the steps of each old run.
    try {
      this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_telemetry_events_run ON telemetry_events(run_id)");
    } catch (error) {
      // The project works without it; only the clean-up is slower.
      console.error("telemetry_events index not made:", error instanceof Error ? error.message : error);
    }
    try {
      // Story 16.9: preview or production, for how long the run is kept. Null: not known.
      this.ctx.storage.sql.exec("ALTER TABLE telemetry_runs ADD COLUMN env_name TEXT");
    } catch {
      // Column already exists
    }
    // Story 8.2 (AD-9): proposals tables created before the plain summary and risk get them as nullable columns, so old
    // rows read as null (and are described on read). The tables count as ready only when each ALTER added its column or
    // found it there already; any other error leaves them unmarked, so the next call tries again.
    let proposalColumnsReady = true;
    for (const sql of PROPOSAL_DESCRIPTION_COLUMNS) {
      try {
        this.ctx.storage.sql.exec(sql);
      } catch (error) {
        if (!isDuplicateColumnError(error)) {
          proposalColumnsReady = false;
          console.error("proposals column not added yet:", error instanceof Error ? error.message : error);
        }
      }
    }
    noteAddressesAtUpgrade(this.ctx.storage.sql);
    this.proposalColumnsReady = proposalColumnsReady;
    this.tablesInitialized = proposalColumnsReady;
  }

  /** How often sockets were closed because an access ended; a socket being opened meanwhile checks its access again. */
  private socketCloses = 0;

  /** Deletes all of this object's storage (every table and key) and its alarm, closes its sockets, and starts empty. */
  /** Whether this object holds nothing at all: no row in any of its tables, no open socket and no alarm. */
  public async holdsNothing(): Promise<boolean> {
    if (this.ctx.getWebSockets().length > 0) return false;
    const tables = this.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
      .toArray();
    for (const { name } of tables) {
      const rows = this.ctx.storage.sql.exec<{ hit: number }>(`SELECT EXISTS (SELECT 1 FROM "${name.replace(/"/g, '""')}") AS hit`).toArray();
      if (Number(rows[0]?.hit ?? 0) === 1) return false;
    }
    return (await this.ctx.storage.getAlarm()) === null;
  }

  /** Reads and writes nothing else: an object that was never used stays without tables. */
  private head(): BlueprintHead {
    const sql = this.ctx.storage.sql;
    const none = { holds: false, orgId: null, revision: 0, semanticHash: null };
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'").toArray().length === 0) return none;
    // org_id came later: an object from before it says so by itself, in tables that are there.
    this.ensureTables();
    const row = sql
      .exec<{ org_id: string | null; current_revision: number; semantic_hash: string }>(
        "SELECT org_id, current_revision, semantic_hash FROM project_meta LIMIT 1",
      )
      .toArray()[0];
    return row ? { holds: true, orgId: row.org_id, revision: Number(row.current_revision), semanticHash: row.semantic_hash } : none;
  }

  /** How often this object was emptied: an edit committed before that is gone. */
  private emptied = 0;

  public async purgeAllState(): Promise<void> {
    this.emptied += 1;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "project deleted");
      } catch {
        // Already closed.
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.tablesInitialized = false;
    this.proposalColumnsReady = false;
    this.ensureTables();
  }

  /** How often this object was asked to empty itself: a holder looked up before that is looked up again. */
  private purges = 0;
  /** The `projects.unique_id` this object's state was last found to belong to; null after a purge. */
  private uniqueId: string | null = null;

  /** Whether this object's state was written for `orgId`. A purge wipes the record, so it never outlives its project. */
  private isHeldBy(orgId: string): boolean {
    this.ensureTables();
    return this.ctx.storage.sql.exec<{ org_id: string | null }>("SELECT org_id FROM project_meta LIMIT 1").toArray()[0]?.org_id === orgId;
  }

  /**
   * Why a write for `input.orgId` may not happen, as a response, or null. The projects row says who holds the project; it is
   * read only when this object's own record does not name the caller's organization (a first write, or after a purge). The
   * caller writes right after a null, with nothing in between, so the answer still holds.
   */
  private async refuseWrite(
    input: { project: string; orgId?: string; create?: boolean; author?: AuthorAttribution },
    check: () => Promise<ApplyBatchOutcome> = () => Promise.resolve({ ok: true } as ApplyBatchOutcome),
  ): Promise<Response | null> {
    const { orgId, project } = input;
    const db = this.env.STUDIO_DB;
    if (!db || orgId === undefined) return null;
    let seen: number;
    do {
      seen = this.purges;
      if (this.isHeldBy(orgId)) return null;
      await ensureStudioD1Schema(db);
      const by = { env: this.env, person: input.author?.onBehalfOf ?? input.author?.id };
      const refused = await refuseOtherHolder(db, { project, orgId, create: input.create === true, by }, async () => {
        const tried = await check();
        return tried.ok ? null : tried;
      });
      if (refused) return Response.json({ error: refused.error }, { status: refused.status });
    } while (seen !== this.purges);
    return null;
  }

  /**
   * Story 14.42: why something of the project `uniqueId` may not be written or shown here, or null: another project, also one of
   * the same organization, has the name now. The projects row is read once, and again after a purge. As with refuseWrite, the
   * caller writes right after a null.
   */
  private async refuseLaterProject(project: string, uniqueId: string | undefined): Promise<Response | null> {
    const db = this.env.STUDIO_DB;
    if (!db || uniqueId === undefined) return null;
    let seen: number;
    do {
      seen = this.purges;
      if (this.uniqueId === uniqueId) return null;
      const row = await db.prepare("SELECT unique_id FROM projects WHERE project_id = ?").bind(project).first<{ unique_id: string | null }>();
      if (row?.unique_id !== uniqueId) {
        const { status, error } = projectRemoved(project);
        return Response.json({ error }, { status });
      }
    } while (seen !== this.purges);
    this.uniqueId = uniqueId;
    return null;
  }

  /** What `change` would answer, with everything it wrote taken back. */
  private tryOut<T>(change: () => T): T {
    const undo = new Error("tried out");
    const tried: T[] = [];
    try {
      this.ctx.storage.transactionSync(() => {
        tried.push(change());
        throw undo;
      });
    } catch (error) {
      if (error !== undo) throw error;
    }
    return tried[0]!;
  }

  public initProject(project: string, orgId?: string): ProjectStatePayload {
    this.ensureTables();
    const empty = createEmptyBlueprint(project);
    const initialHash = semanticHash(empty);
    const nowIso = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO project_meta (project_id, org_id, current_revision, current_state, semantic_hash, updated_at)
       VALUES (?, ?, 0, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         org_id = COALESCE(excluded.org_id, project_meta.org_id)`,
      project,
      orgId ?? null,
      JSON.stringify(empty),
      initialHash,
      nowIso,
    );
    return this.getProjectState(project);
  }

  public getProjectState(project: string): ProjectStatePayload {
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{
        project_id: string;
        org_id: string | null;
        current_revision: number;
        current_state: string;
        semantic_hash: string;
        updated_at: string;
      }>("SELECT project_id, org_id, current_revision, current_state, semantic_hash, updated_at FROM project_meta LIMIT 1")
      .toArray();

    const row = rows[0];
    if (!row) {
      const empty = createEmptyBlueprint(project);
      return {
        project,
        exists: false,
        revision: 0,
        state: empty,
        semanticHash: semanticHash(empty),
        readiness: computeReadiness(empty, catalog, catalogNodeRegistry),
      };
    }

    const state = JSON.parse(row.current_state) as BlueprintState;
    const pinnedOutputs = this.getAllPinnedOutputs();
    return {
      project: row.project_id,
      ...(row.org_id ? { orgId: row.org_id } : {}),
      exists: true,
      revision: Number(row.current_revision),
      state,
      semanticHash: row.semantic_hash,
      readiness: computeReadiness(state, catalog, catalogNodeRegistry),
      ...(Object.keys(pinnedOutputs).length > 0 ? { pinnedOutputs } : {}),
    };
  }

  public getSummary(project = "default-project"): ProjectStatePayload & {
    revisions: RevisionSummary[];
    brickCount: number;
    entityCount: number;
    workflowCount: number;
  } {
    const statePayload = this.getProjectState(project);
    const revHistory = this.listRevisions(statePayload.project, { limit: 50 });
    return {
      ...statePayload,
      revisions: revHistory.revisions,
      brickCount: statePayload.state.bricks?.length ?? 0,
      entityCount: statePayload.state.entities?.length ?? 0,
      workflowCount: statePayload.state.workflows?.length ?? 0,
    };
  }

  public getAllPinnedOutputs(): Record<string, Record<string, PinnedNodeOutput>> {
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{
        workflow_id: string;
        node_id: string;
        output_json: string;
        source_run_id: string | null;
        pinned_at: string;
      }>("SELECT workflow_id, node_id, output_json, source_run_id, pinned_at FROM pinned_outputs ORDER BY workflow_id ASC, node_id ASC")
      .toArray();

    const byWorkflow: Record<string, Record<string, PinnedNodeOutput>> = {};
    for (const r of rows) {
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(r.output_json);
      } catch {
        parsed = r.output_json;
      }
      const wfMap = (byWorkflow[r.workflow_id] ??= {});
      wfMap[r.node_id] = {
        output: parsed,
        ...(r.source_run_id ? { sourceRunId: r.source_run_id } : {}),
        pinnedAt: r.pinned_at,
      };
    }
    return byWorkflow;
  }

  public getWorkflowPinnedOutputs(workflowId: string): Record<string, PinnedNodeOutput> {
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{
        node_id: string;
        output_json: string;
        source_run_id: string | null;
        pinned_at: string;
      }>("SELECT node_id, output_json, source_run_id, pinned_at FROM pinned_outputs WHERE workflow_id = ? ORDER BY node_id ASC", workflowId)
      .toArray();

    const pins: Record<string, PinnedNodeOutput> = {};
    for (const r of rows) {
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(r.output_json);
      } catch {
        parsed = r.output_json;
      }
      pins[r.node_id] = {
        output: parsed,
        ...(r.source_run_id ? { sourceRunId: r.source_run_id } : {}),
        pinnedAt: r.pinned_at,
      };
    }
    return pins;
  }

  public setPinnedOutput(
    workflowId: string,
    nodeId: string,
    input: {
      output: unknown;
      sourceRunId?: string | null;
      pinnedAt?: string;
    },
  ): PinnedNodeOutput {
    this.ensureTables();
    const pinnedAt = input.pinnedAt ?? new Date().toISOString();
    const sourceRunId = input.sourceRunId ?? null;
    const outputJson = JSON.stringify(input.output ?? {});
    this.ctx.storage.sql.exec(
      `INSERT INTO pinned_outputs (workflow_id, node_id, output_json, source_run_id, pinned_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workflow_id, node_id) DO UPDATE SET
         output_json = excluded.output_json,
         source_run_id = excluded.source_run_id,
         pinned_at = excluded.pinned_at`,
      workflowId,
      nodeId,
      outputJson,
      sourceRunId,
      pinnedAt,
    );
    return {
      output: input.output ?? {},
      ...(sourceRunId ? { sourceRunId } : {}),
      pinnedAt,
    };
  }

  public deletePinnedOutput(workflowId: string, nodeId: string): boolean {
    this.ensureTables();
    this.ctx.storage.sql.exec("DELETE FROM pinned_outputs WHERE workflow_id = ? AND node_id = ?", workflowId, nodeId);
    return true;
  }

  public getStateAtRevision(project: string, targetRevision: number): ProjectStatePayload | null {
    this.ensureTables();
    if (targetRevision === 0) {
      const empty = createEmptyBlueprint(project);
      return {
        project,
        revision: 0,
        parentRevision: 0,
        state: empty,
        semanticHash: semanticHash(empty),
        readiness: computeReadiness(empty, catalog, catalogNodeRegistry),
      };
    }

    const revRows = this.ctx.storage.sql
      .exec<{
        revision: number;
        parent_revision: number;
        rebased_from: number | null;
        author_type: "human" | "agent";
        author_id: string;
        author_client: string | null;
        author_on_behalf_of: string | null;
        summary: string;
        ops_json: string;
        semantic_hash: string;
        created_at: string;
      }>(
        "SELECT revision, parent_revision, rebased_from, author_type, author_id, author_client, author_on_behalf_of, summary, ops_json, semantic_hash, created_at FROM revisions WHERE revision = ?",
        targetRevision,
      )
      .toArray();

    const revRow = revRows[0];
    if (!revRow) {
      return null;
    }

    const snapRows = this.ctx.storage.sql
      .exec<{
        revision: number;
        state_json: string;
      }>("SELECT revision, state_json FROM snapshots WHERE revision <= ? ORDER BY revision DESC LIMIT 1", targetRevision)
      .toArray();

    let state: BlueprintState;
    let startRevision: number;
    if (snapRows[0]) {
      state = JSON.parse(snapRows[0].state_json) as BlueprintState;
      startRevision = Number(snapRows[0].revision) + 1;
    } else {
      state = createEmptyBlueprint(project);
      startRevision = 1;
    }

    if (startRevision <= targetRevision) {
      const stepRows = this.ctx.storage.sql
        .exec<{
          revision: number;
          ops_json: string;
        }>("SELECT revision, ops_json FROM revisions WHERE revision >= ? AND revision <= ? ORDER BY revision ASC", startRevision, targetRevision)
        .toArray();

      for (const step of stepRows) {
        const ops = JSON.parse(step.ops_json) as unknown[];
        const res = applyOps(state, ops, historyCatalog);
        if (!res.ok) {
          throw new Error(`Failed to replay revision ${step.revision} for project "${project}": ${JSON.stringify(res.errors)}`);
        }
        state = res.state;
      }
    }

    const computedHash = semanticHash(state);
    const author: AuthorAttribution = {
      type: revRow.author_type,
      id: revRow.author_id,
      ...(revRow.author_client ? { client: revRow.author_client } : {}),
      ...(revRow.author_on_behalf_of ? { onBehalfOf: revRow.author_on_behalf_of } : {}),
    };
    const opCount = (JSON.parse(revRow.ops_json) as unknown[]).length;

    return {
      project,
      revision: Number(revRow.revision),
      parentRevision: Number(revRow.parent_revision),
      ...(revRow.rebased_from !== null && revRow.rebased_from !== undefined ? { rebasedFrom: Number(revRow.rebased_from) } : {}),
      author,
      summary: revRow.summary,
      opCount,
      state,
      semanticHash: computedHash,
      readiness: computeReadiness(state, catalog, catalogNodeRegistry),
      createdAt: revRow.created_at,
    };
  }

  public listRevisions(project: string, options?: { limit?: number; beforeRevision?: number }): RevisionHistoryPayload {
    this.ensureTables();
    const limit = Math.max(1, Math.min(100, options?.limit ?? 20));
    const beforeRevision = options?.beforeRevision;

    type RevisionQueryRow = {
      revision: number;
      parent_revision: number;
      rebased_from: number | null;
      author_type: "human" | "agent";
      author_id: string;
      author_client: string | null;
      author_on_behalf_of: string | null;
      summary: string;
      ops_json: string;
      semantic_hash: string;
      created_at: string;
    };

    const rows =
      beforeRevision !== undefined
        ? this.ctx.storage.sql
            .exec<RevisionQueryRow>(
              `SELECT revision, parent_revision, rebased_from, author_type, author_id, author_client, author_on_behalf_of, summary, ops_json, semantic_hash, created_at
               FROM revisions
               WHERE revision < ?
               ORDER BY revision DESC
               LIMIT ?`,
              beforeRevision,
              limit + 1,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<RevisionQueryRow>(
              `SELECT revision, parent_revision, rebased_from, author_type, author_id, author_client, author_on_behalf_of, summary, ops_json, semantic_hash, created_at
               FROM revisions
               ORDER BY revision DESC
               LIMIT ?`,
              limit + 1,
            )
            .toArray();

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const revisions: RevisionSummary[] = pageRows.map((row) => {
      const parsedOps = JSON.parse(row.ops_json) as Op[];
      return {
        revision: Number(row.revision),
        parentRevision: Number(row.parent_revision),
        ...(row.rebased_from !== null && row.rebased_from !== undefined ? { rebasedFrom: Number(row.rebased_from) } : {}),
        author: {
          type: row.author_type,
          id: row.author_id,
          ...(row.author_client ? { client: row.author_client } : {}),
          ...(row.author_on_behalf_of ? { onBehalfOf: row.author_on_behalf_of } : {}),
        },
        summary: row.summary,
        semanticHash: row.semantic_hash,
        createdAt: row.created_at,
        opCount: parsedOps.length,
        ops: parsedOps,
      };
    });

    const nextBeforeRevision = hasMore && revisions.length > 0 ? revisions[revisions.length - 1]!.revision : null;

    return {
      project,
      revisions,
      hasMore,
      nextBeforeRevision,
    };
  }

  public getDiff(
    project: string,
    fromRevision: number,
    toRevision: number,
  ): { ok: true; status: 200; data: SemanticDiffPayload } | { ok: false; status: 404; error: { code: string; message: string } } {
    this.ensureTables();
    const stateA = this.getStateAtRevision(project, fromRevision);
    if (!stateA) {
      return {
        ok: false,
        status: 404,
        error: {
          code: "REVISION_NOT_FOUND",
          message: `revision ${fromRevision} not found`,
        },
      };
    }

    const stateB = this.getStateAtRevision(project, toRevision);
    if (!stateB) {
      return {
        ok: false,
        status: 404,
        error: {
          code: "REVISION_NOT_FOUND",
          message: `revision ${toRevision} not found`,
        },
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        project,
        fromRevision,
        toRevision,
        fromSemanticHash: stateA.semanticHash,
        toSemanticHash: stateB.semanticHash,
        diff: computeSemanticDiff(stateA.state, stateB.state),
      },
    };
  }

  public async revertToRevision(input: RevertInput): Promise<ApplyBatchOutcome> {
    this.ensureTables();

    const metaRows = this.ctx.storage.sql
      .exec<{
        project_id: string;
        current_revision: number;
        current_state: string;
      }>("SELECT project_id, current_revision, current_state FROM project_meta LIMIT 1")
      .toArray();

    const meta = metaRows[0];
    const currentRevision = meta ? Number(meta.current_revision) : 0;
    const currentState = meta ? (JSON.parse(meta.current_state) as BlueprintState) : createEmptyBlueprint(input.project);

    // Nothing is awaited from here to the commit in applyBatch, so no other change lands in between.
    const moved = approvedRevisionConflict(input.approvedRevision, { revision: currentRevision, state: currentState });
    if (moved) return moved;
    if (input.baseRevision !== undefined && input.baseRevision !== currentRevision) {
      return {
        ok: false,
        status: 409,
        error: {
          code: "CONFLICT",
          message: `Base revision ${input.baseRevision} does not match current revision ${currentRevision}`,
          baseRevision: input.baseRevision,
          currentRevision,
          conflicts: [],
          currentState,
          interveningOps: [],
        },
      };
    }

    if (!Number.isInteger(input.targetRevision) || input.targetRevision < 0 || input.targetRevision >= currentRevision) {
      return {
        ok: false,
        status: 422,
        error: {
          code: "VALIDATION_FAILED",
          issues: [
            {
              code: "INVALID_TARGET_REVISION",
              path: "targetRevision",
              message: `targetRevision ${input.targetRevision} must be an integer between 0 and ${Math.max(0, currentRevision - 1)} (currentRevision is ${currentRevision})`,
              suggestedFix: `Provide a targetRevision < ${currentRevision}`,
            },
          ],
        },
      };
    }

    if (input.targetRevision > 0) {
      const targetExists = this.ctx.storage.sql
        .exec<{ revision: number }>("SELECT revision FROM revisions WHERE revision = ? LIMIT 1", input.targetRevision)
        .toArray();
      if (!targetExists[0]) {
        return {
          ok: false,
          status: 422,
          error: {
            code: "VALIDATION_FAILED",
            issues: [
              {
                code: "REVISION_NOT_FOUND",
                path: "targetRevision",
                message: `targetRevision ${input.targetRevision} does not exist`,
                suggestedFix: "Choose an existing revision from GET /revisions",
              },
            ],
          },
        };
      }
    }

    const revRows = this.ctx.storage.sql
      .exec<{
        revision: number;
        inverse_ops_json: string;
      }>(
        `SELECT revision, inverse_ops_json
         FROM revisions
         WHERE revision > ? AND revision <= ?
         ORDER BY revision DESC`,
        input.targetRevision,
        currentRevision,
      )
      .toArray();

    const nextRevision = currentRevision + 1;
    const revertOps: Op[] = [];
    let idx = 0;
    for (const row of revRows) {
      const rowInverseOps = JSON.parse(row.inverse_ops_json) as Op[];
      for (const invOp of rowInverseOps) {
        idx += 1;
        revertOps.push({
          ...invOp,
          opId: `revert-r${nextRevision}-to-r${input.targetRevision}-${idx}`,
        });
      }
    }

    return this.applyBatch(
      {
        project: input.project,
        ...(input.orgId !== undefined ? { orgId: input.orgId } : {}),
        ...(input.callerRole !== undefined ? { callerRole: input.callerRole } : {}),
        baseRevision: currentRevision,
        author: input.author,
        summary: `Revert to revision ${input.targetRevision}`,
        ops: revertOpsPastRetired(revertOps, currentState, catalog),
      },
      { builtHere: true, exact: true },
    );
  }

  public getSnapshots(): SnapshotRecord[] {
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{
        revision: number;
        state_json: string;
        semantic_hash: string;
        created_at: string;
      }>("SELECT revision, state_json, semantic_hash, created_at FROM snapshots ORDER BY revision ASC")
      .toArray();

    return rows.map((row) => ({
      revision: Number(row.revision),
      state: JSON.parse(row.state_json) as BlueprintState,
      semanticHash: row.semantic_hash,
      createdAt: row.created_at,
    }));
  }

  /** The inverses this project stored with its revisions, of those revisions whose inverses have `text`. */
  private storedInverses(text: string): unknown[] {
    const rows = this.ctx.storage.sql
      .exec<{ inverse_ops_json: string }>("SELECT inverse_ops_json FROM revisions WHERE instr(inverse_ops_json, ?) > 0", text)
      .toArray();
    return rows.flatMap((row) => JSON.parse(row.inverse_ops_json) as unknown[]);
  }

  /** The caller's ops, then those that end the keys of the steps they remove. An undo of an older removal keeps the step's key. */
  private endStepKeys(state: BlueprintState, parsed: readonly Op[], raw: readonly unknown[], revision: number): unknown[] {
    const having = (stepId: string) => this.storedInverses(`"id":${JSON.stringify(stepId)}`);
    const putsBack = (op: Op) => op.type === "add_node" && having(op.node.id).some((i) => inverseFingerprint(i) === inverseFingerprint(op));
    const removedEarlier = (stepId: string) => stepsPutBackBy(having(stepId)).includes(stepId);
    const options = { idPrefix: `end-key-r${revision}`, putsBack, removedEarlier };
    return [...raw, ...withEndedStepKeys(state, parsed, catalog, options).slice(parsed.length)];
  }

  /** A 422 when an op carries `restore` but is not an inverse a revision of this project stored; else null. */
  private refuseUnstoredRestore(ops: readonly unknown[]): ApplyBatchOutcome | null {
    const restoring = ops.filter(carriesRestore);
    if (restoring.length === 0) return null;
    const stored = new Set(this.storedInverses('"restore":true').map(inverseFingerprint));
    const stray = restoring.find((op) => !stored.has(inverseFingerprint(op)));
    if (!stray) return null;
    const opId = typeof (stray as { opId?: unknown }).opId === "string" ? (stray as { opId: string }).opId : "op";
    return {
      ok: false,
      status: 422,
      error: {
        code: "VALIDATION_FAILED",
        issues: [
          {
            code: "RESTORE_NOT_ALLOWED",
            path: `ops.${opId}.restore`,
            message: "restore is set only on the undo of a stored revision; a new change can't carry it",
            suggestedFix: "Remove restore from the op, or undo with the revert endpoint (revert_to_revision)",
          },
        ],
      },
    };
  }

  /**
   * `builtHere`: this object made the ops for the current revision (a revert, an import, an accepted proposal), so they are
   * always a new change. Only a caller's ops can be a retry of a change already committed under the same op ids.
   * `exact`: the ops give a whole state (an earlier revision, an imported blueprint) with the keys it has: none are ended.
   * `onCommit` runs in the transaction that commits the revision: what it writes is kept or dropped with it.
   */
  public async applyBatch(
    rawInput: ApplyOpsInput,
    { builtHere = false, exact = false, onCommit }: { builtHere?: boolean; exact?: boolean; onCommit?: (revision: number) => void } = {},
  ): Promise<ApplyBatchOutcome> {
    this.ensureTables();
    // Story 6.13: an imported API applied directly by a human records that human as the one who acknowledged its losses.
    // A proposal's accept commits on behalf of the reviewer (onBehalfOf) and has already stamped the reviewer: not here.
    const input =
      rawInput.mode !== "propose" && rawInput.author.type === "human" && !rawInput.author.onBehalfOf && Array.isArray(rawInput.ops)
        ? { ...rawInput, ops: stampIntegrationApprover(rawInput.ops, rawInput.author.id) }
        : rawInput;

    if (!Array.isArray(input.ops) || input.ops.length === 0) {
      return {
        ok: false,
        status: 422,
        error: {
          code: "VALIDATION_FAILED",
          issues: [
            {
              code: "EMPTY_OPS",
              path: "ops",
              message: "ops array must contain at least one operation",
              suggestedFix: "Provide at least one operation in ops",
            },
          ],
        },
      };
    }

    // Story 9.5 review: `restore` skips checks a new change must pass, so only an inverse this project stored with one
    // of its revisions may carry it (undo, revert and Studio's history replay send exactly those). A caller's own op
    // with `restore` is refused, for an apply and a proposal alike.
    const restoreRefusal = this.refuseUnstoredRestore(input.ops);
    if (restoreRefusal) return restoreRefusal;
    // Story 14.45. Not for what this project's own history or an accepted proposal builds: the deploy plan tells of those.
    const reserved = builtHere ? null : reservedNameRefusal(namesBoundBy(input.ops));
    if (reserved) return reserved;

    const change = (): ApplyBatchOutcome & { updatedAt?: string; committedOps?: Op[] } => {
      // 1. Check idempotent retry: if every op in the batch was committed before, with its opId and the same content
      const incomingOpIds = input.ops.map((raw) =>
        raw && typeof raw === "object" && typeof (raw as { opId?: unknown }).opId === "string" ? (raw as { opId: string }).opId.trim() : "",
      );

      if (!builtHere && incomingOpIds.every((id) => id.length > 0)) {
        const committedRevisions: number[] = [];
        let allAlreadyCommitted = true;
        for (const [index, opId] of incomingOpIds.entries()) {
          const rows = this.ctx.storage.sql
            .exec<{ revision: number; ops_json: string }>(
              "SELECT c.revision, r.ops_json FROM committed_ops c JOIN revisions r ON r.revision = c.revision WHERE c.op_id = ? LIMIT 1",
              opId,
            )
            .toArray();
          if (rows[0] && wasCommittedAs(JSON.parse(rows[0].ops_json) as unknown[], input.ops[index])) {
            committedRevisions.push(Number(rows[0].revision));
          } else {
            allAlreadyCommitted = false;
            break;
          }
        }

        if (allAlreadyCommitted && committedRevisions.length > 0) {
          const committedRev = Math.max(...committedRevisions);
          const existing = this.getStateAtRevision(input.project, committedRev);
          if (existing) {
            return {
              ok: true,
              status: 200,
              idempotent: true,
              data: {
                project: existing.project,
                revision: existing.revision,
                parentRevision: existing.parentRevision ?? Math.max(0, existing.revision - 1),
                ...(existing.rebasedFrom !== undefined ? { rebasedFrom: existing.rebasedFrom } : {}),
                author: existing.author ?? input.author,
                summary: existing.summary ?? generateBatchSummary(input.ops as Op[]),
                state: existing.state,
                semanticHash: existing.semanticHash,
                readiness: existing.readiness,
              },
            };
          }
        }
      }

      const metaRows = this.ctx.storage.sql
        .exec<{
          project_id: string;
          org_id: string | null;
          current_revision: number;
          current_state: string;
        }>("SELECT project_id, org_id, current_revision, current_state FROM project_meta LIMIT 1")
        .toArray();

      const meta = metaRows[0];
      const currentRevision = meta ? Number(meta.current_revision) : 0;
      const currentState = meta ? (JSON.parse(meta.current_state) as BlueprintState) : createEmptyBlueprint(input.project);

      // 2. Reject if baseRevision is ahead of currentRevision
      if (input.baseRevision !== undefined && input.baseRevision > currentRevision) {
        return {
          ok: false,
          status: 409,
          error: {
            code: "CONFLICT",
            message: "Base revision is ahead of current committed revision",
            baseRevision: input.baseRevision,
            currentRevision,
            conflicts: [],
            currentState,
            interveningOps: [],
          },
        };
      }

      // 3. Parse incoming ops with OpSchema so invalid op shapes fail with 422 before rebase analysis
      const parsedIncomingOps: Op[] = [];
      for (const rawOp of input.ops) {
        const parsed = OpSchema.safeParse(rawOp);
        if (!parsed.success) {
          const appliedErr = applyOps(currentState, input.ops, catalog);
          return {
            ok: false,
            status: 422,
            error: {
              code: "VALIDATION_FAILED",
              issues: appliedErr.ok
                ? [
                    {
                      code: "INVALID_OP",
                      path: "ops",
                      message: "Invalid operation payload",
                    },
                  ]
                : appliedErr.errors,
            },
          };
        }
        parsedIncomingOps.push(parsed.data as Op);
      }

      // Story 14.15: a step's key ends with the step, by ops of this batch.
      const ops = exact ? input.ops : this.endStepKeys(currentState, parsedIncomingOps, input.ops, currentRevision + 1);

      // 4. Stale baseRevision: check target overlap and auto-rebase if disjoint
      let rebasedFrom: number | undefined;
      if (input.baseRevision !== undefined && input.baseRevision < currentRevision) {
        const baseState = this.getStateAtRevision(input.project, input.baseRevision)?.state ?? createEmptyBlueprint(input.project);

        const interveningRows = this.ctx.storage.sql
          .exec<{
            revision: number;
            author_type: "human" | "agent";
            author_id: string;
            author_client: string | null;
            ops_json: string;
          }>(
            `SELECT revision, author_type, author_id, author_client, ops_json
             FROM revisions
             WHERE revision > ? AND revision <= ?
             ORDER BY revision ASC`,
            input.baseRevision,
            currentRevision,
          )
          .toArray();

        const touchedTargets = new Map<string, { revision: number; author: AuthorAttribution; opId: string }>();
        const interveningOps: InterveningOpRecord[] = [];

        for (const row of interveningRows) {
          const revNum = Number(row.revision);
          const rowAuthor: AuthorAttribution = {
            type: row.author_type,
            id: row.author_id,
            ...(row.author_client ? { client: row.author_client } : {}),
          };
          const rowOps = JSON.parse(row.ops_json) as Op[];
          for (const committedOp of rowOps) {
            interveningOps.push({
              ...committedOp,
              revision: revNum,
              author: rowAuthor,
            });
            const keys = collectOpTargets(committedOp, baseState, currentState);
            for (const key of keys) {
              touchedTargets.set(key, {
                revision: revNum,
                author: rowAuthor,
                opId: committedOp.opId,
              });
            }
          }
        }

        const conflicts: ConflictDetail[] = [];
        for (const incomingOp of parsedIncomingOps) {
          const keys = collectOpTargets(incomingOp, baseState, currentState);
          for (const key of keys) {
            const hit = touchedTargets.get(key);
            if (hit) {
              conflicts.push({
                opId: incomingOp.opId,
                target: key,
                conflictingRevision: hit.revision,
                conflictingAuthor: hit.author,
              });
              break;
            }
          }
        }

        if (conflicts.length > 0) {
          return {
            ok: false,
            status: 409,
            error: {
              code: "CONFLICT",
              message: "Base revision is stale and changes overlap with committed revisions",
              baseRevision: input.baseRevision,
              currentRevision,
              conflicts,
              currentState,
              interveningOps,
            },
          };
        }

        const rebasedApplied = applyOps(currentState, ops, catalog);
        if (!rebasedApplied.ok) {
          const lastIntervening = interveningRows[interveningRows.length - 1];
          const fallbackRevision = lastIntervening ? Number(lastIntervening.revision) : currentRevision;
          const fallbackAuthor: AuthorAttribution = lastIntervening
            ? {
                type: lastIntervening.author_type,
                id: lastIntervening.author_id,
                ...(lastIntervening.author_client ? { client: lastIntervening.author_client } : {}),
              }
            : { type: "human", id: "unknown" };

          const semanticConflicts: ConflictDetail[] = parsedIncomingOps.map((op) => {
            const keys = collectOpTargets(op, baseState, currentState);
            return {
              opId: op.opId,
              target: keys[0] ?? op.type,
              conflictingRevision: fallbackRevision,
              conflictingAuthor: fallbackAuthor,
            };
          });

          return {
            ok: false,
            status: 409,
            error: {
              code: "CONFLICT",
              message: "Base revision is stale and rebased operations failed validation against current state",
              baseRevision: input.baseRevision,
              currentRevision,
              conflicts: semanticConflicts,
              currentState,
              interveningOps,
              issues: rebasedApplied.errors,
            },
          };
        }

        rebasedFrom = input.baseRevision;
      }

      const applied = applyOps(currentState, ops, catalog);
      if (!applied.ok) {
        return {
          ok: false,
          status: 422,
          error: {
            code: "VALIDATION_FAILED",
            issues: applied.errors,
          },
        };
      }

      const nowIso = new Date().toISOString();
      const summary = input.summary && input.summary.trim().length > 0 ? input.summary.trim() : generateBatchSummary(parsedIncomingOps);
      const resolvedOrgId = input.orgId ?? meta?.org_id ?? null;

      if (input.mode === "propose") {
        const proposedState = applied.state;
        const proposedReadiness = computeReadiness(proposedState, catalog, catalogNodeRegistry);
        const diff = computeSemanticDiff(currentState, proposedState);
        const proposalId =
          input.proposalId && input.proposalId.trim().length > 0 ? input.proposalId.trim() : `prop_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

        if (!meta) {
          const initialHash = semanticHash(currentState);
          this.ctx.storage.sql.exec(
            `INSERT INTO project_meta (project_id, org_id, current_revision, current_state, semantic_hash, updated_at)
             VALUES (?, ?, 0, ?, ?, ?)
             ON CONFLICT(project_id) DO NOTHING`,
            input.project,
            resolvedOrgId,
            JSON.stringify(currentState),
            initialHash,
            nowIso,
          );
        }

        // AD-9: the plain summary and risk are worked out once, here, and stored, so every read gives the same answer.
        const description = describeProposal(parsedIncomingOps, diff, {
          currentState,
          currentCatalogVersion: currentState.metadata?.catalogVersion ?? null,
          liveProduction: input.liveProduction === true,
        });
        this.insertProposalRow(
          [
            proposalId,
            input.project,
            currentRevision,
            JSON.stringify(input.author),
            JSON.stringify(parsedIncomingOps),
            summary,
            JSON.stringify(diff),
            JSON.stringify(proposedState),
            JSON.stringify(proposedReadiness),
            nowIso,
          ],
          description,
        );

        const proposalRecord: ProposalRecord = {
          proposalId,
          project: input.project,
          baseRev: currentRevision,
          actor: input.author,
          ops: parsedIncomingOps,
          summary,
          status: "pending",
          diff,
          proposedState,
          proposedReadiness,
          createdAt: nowIso,
          reviewedAt: null,
          reviewedBy: null,
          rejectionReason: null,
          acceptedRev: null,
          acceptedOpIds: null,
          ...description,
        };

        const currentSemanticHash = semanticHash(currentState);
        const currentReadiness = computeReadiness(currentState, catalog, catalogNodeRegistry);

        return {
          ok: true,
          status: 200,
          updatedAt: nowIso,
          committedOps: parsedIncomingOps,
          data: {
            project: input.project,
            ...(resolvedOrgId ? { orgId: resolvedOrgId } : {}),
            revision: currentRevision,
            parentRevision: currentRevision,
            ...(rebasedFrom !== undefined ? { rebasedFrom } : {}),
            author: input.author,
            summary,
            state: currentState,
            semanticHash: currentSemanticHash,
            readiness: currentReadiness,
            mode: "propose",
            status: "pending",
            proposalId,
            proposal: proposalRecord,
            diff,
            proposedState,
            proposedReadiness,
          },
        };
      }

      const parentRevision = currentRevision;
      const nextRevision = currentRevision + 1;
      const nextState = applied.state;
      const nextStateJson = JSON.stringify(nextState);
      const nextSemanticHash = semanticHash(nextState);

      this.ctx.storage.sql.exec(
        `INSERT INTO revisions (
          revision, parent_revision, rebased_from, author_type, author_id, author_client,
          author_on_behalf_of, summary, ops_json, inverse_ops_json, semantic_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        nextRevision,
        parentRevision,
        rebasedFrom ?? null,
        input.author.type,
        input.author.id,
        input.author.client ?? null,
        input.author.onBehalfOf ?? null,
        summary,
        JSON.stringify(ops),
        JSON.stringify(applied.inverseOps),
        nextSemanticHash,
        nowIso,
      );

      for (const op of parsedIncomingOps) {
        this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO committed_ops (op_id, revision) VALUES (?, ?)`, op.opId, nextRevision);
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO project_meta (project_id, org_id, current_revision, current_state, semantic_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           org_id = COALESCE(excluded.org_id, project_meta.org_id),
           current_revision = excluded.current_revision,
           current_state = excluded.current_state,
           semantic_hash = excluded.semantic_hash,
           updated_at = excluded.updated_at`,
        input.project,
        resolvedOrgId,
        nextRevision,
        nextStateJson,
        nextSemanticHash,
        nowIso,
      );

      if (nextRevision % 50 === 0) {
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO snapshots (revision, state_json, semantic_hash, created_at)
           VALUES (?, ?, ?, ?)`,
          nextRevision,
          nextStateJson,
          nextSemanticHash,
          nowIso,
        );
      }

      onCommit?.(nextRevision);

      const readiness = computeReadiness(nextState, catalog, catalogNodeRegistry);
      return {
        ok: true,
        status: 200,
        updatedAt: nowIso,
        committedOps: [...parsedIncomingOps, ...(ops.slice(parsedIncomingOps.length) as Op[])],
        data: {
          project: input.project,
          ...(resolvedOrgId ? { orgId: resolvedOrgId } : {}),
          revision: nextRevision,
          parentRevision,
          ...(rebasedFrom !== undefined ? { rebasedFrom } : {}),
          author: input.author,
          summary,
          state: nextState,
          semanticHash: nextSemanticHash,
          readiness,
          mode: "apply",
        },
      };
    };
    if (input.dryRun) return this.tryOut(change);
    const txResult = this.ctx.storage.transactionSync(change);

    if (!txResult.ok) {
      return txResult;
    }

    if (txResult.data.mode === "propose" && txResult.data.proposal) {
      this.broadcastProposalEvent("created", txResult.data.proposal);
      return {
        ok: true,
        status: 200,
        data: txResult.data,
      };
    }

    if (!txResult.idempotent) {
      const timestamp = txResult.updatedAt ?? new Date().toISOString();
      const db = this.env.STUDIO_DB;
      if (db) {
        const orgId = input.orgId ?? (txResult.data as { orgId?: string }).orgId ?? "org_default";
        const { project, revision, semanticHash: hash } = txResult.data;
        const emptied = this.emptied;
        let gone = false;
        // The revision is committed above, so the row of the project list never fails it; the next change writes it again.
        const { notRecorded } = await recordedAfter(async () => {
          await ensureStudioD1Schema(db);
          if (this.emptied !== emptied) return;
          const recorded = await db
            .prepare("UPDATE projects SET current_revision = ?, semantic_hash = ?, updated_at = ? WHERE project_id = ? AND org_id = ?")
            .bind(revision, hash, timestamp, project, orgId)
            .run();
          gone = input.orgId !== undefined && recorded.meta?.changes === 0;
        });
        // The project went while this was written, or went and was made again. Its purge takes the revision with it, so it is
        // not answered as saved.
        if (gone || this.emptied !== emptied) return projectRemoved(project) as Extract<ApplyBatchOutcome, { status: 404 }>;
        if (notRecorded) txResult.data = { ...txResult.data, notRecorded };
      }

      this.broadcastRevision({
        type: "revision",
        project: txResult.data.project,
        revision: txResult.data.revision,
        parentRevision: txResult.data.parentRevision,
        ops: txResult.committedOps ?? (input.ops as Op[]),
        author: txResult.data.author,
        summary: txResult.data.summary,
        semanticHash: txResult.data.semanticHash,
        readiness: txResult.data.readiness,
        timestamp,
      });
    }

    return {
      ok: true,
      status: 200,
      ...(txResult.idempotent ? { idempotent: true } : {}),
      data: txResult.data,
    };
  }

  private broadcastRevision(envelope: {
    type: "revision";
    project: string;
    revision: number;
    parentRevision: number;
    ops: Op[];
    author: AuthorAttribution;
    summary: string;
    semanticHash: string;
    readiness: ReadinessResult;
    timestamp: string;
  }): void {
    const payload = JSON.stringify(envelope);
    for (const ws of openSockets(this.ctx)) {
      try {
        ws.send(payload);
      } catch {
        // Ignore send errors on closed/closing WebSockets
      }
    }
  }

  private broadcastProposalEvent(action: "created" | "accepted" | "partially_accepted" | "rejected", proposal: ProposalRecord, revision?: number): void {
    // AD-8: every proposal write sends its Inbox event (ids, plain summary, risk level). The full `proposal` frame below
    // stays only for the legacy store until stories 8.5 and 8.13 remove its readers.
    void emitInboxEvent(this, proposal.project, {
      kind: "proposal",
      id: proposal.proposalId,
      event: action === "created" ? "created" : "decided",
      title: proposal.plainSummary ?? null,
      risk: proposal.risk?.level ?? null,
    });
    const payload = JSON.stringify({
      type: "proposal",
      action,
      project: proposal.project,
      proposal,
      ...(revision !== undefined ? { revision } : {}),
      timestamp: proposal.reviewedAt ?? proposal.createdAt,
    });
    for (const ws of openSockets(this.ctx)) {
      try {
        ws.send(payload);
      } catch {
        // Ignore send errors on closed/closing WebSockets
      }
    }
  }

  private rowToProposalRecord(
    row: {
      proposal_id: string;
      project: string;
      base_rev: number;
      actor_json: string;
      ops_json: string;
      summary: string;
      status: string;
      diff_json: string;
      proposed_state_json: string;
      proposed_readiness_json: string;
      created_at: string;
      reviewed_at: string | null;
      reviewed_by: string | null;
      rejection_reason: string | null;
      accepted_rev: number | null;
      accepted_op_ids_json: string | null;
      plain_summary_json?: string | null;
      risk_json?: string | null;
    },
    context: ProposalReadContext = {},
  ): ProposalRecord {
    // AD-9: the stored plain summary and risk; a row from before story 8.2 (or one that does not parse) is described now.
    const plain = parseStoredJson<{ sentence?: unknown; details?: unknown }>(row.plain_summary_json);
    const risk = parseStoredJson<InboxRisk>(row.risk_json);
    const stored = {
      ...(plain && typeof plain.sentence === "string"
        ? {
            plainSummary: plain.sentence,
            plainSummaryDetails: Array.isArray(plain.details) ? plain.details.filter((d): d is string => typeof d === "string") : [],
          }
        : {}),
      ...(risk && (risk.level === "risky" || risk.level === "normal") && Array.isArray(risk.reasons)
        ? { risk: { level: risk.level, reasons: risk.reasons } }
        : {}),
    };
    const record: ProposalRecord = {
      ...stored,
      proposalId: row.proposal_id,
      project: row.project,
      baseRev: Number(row.base_rev),
      actor: JSON.parse(row.actor_json) as AuthorAttribution,
      ops: JSON.parse(row.ops_json) as Op[],
      summary: row.summary,
      status: row.status as ProposalStatus,
      diff: JSON.parse(row.diff_json) as SemanticDiff,
      proposedState: JSON.parse(row.proposed_state_json) as BlueprintState,
      proposedReadiness: JSON.parse(row.proposed_readiness_json) as ReadinessResult,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at ?? null,
      reviewedBy: row.reviewed_by ? (JSON.parse(row.reviewed_by) as AuthorAttribution) : null,
      rejectionReason: row.rejection_reason ?? null,
      acceptedRev: row.accepted_rev !== null && row.accepted_rev !== undefined ? Number(row.accepted_rev) : null,
      acceptedOpIds: row.accepted_op_ids_json ? (JSON.parse(row.accepted_op_ids_json) as string[]) : null,
    };
    if (record.plainSummary !== undefined && record.risk !== undefined) return record;
    // A row from before story 8.2 (or with unreadable values): described from its base revision's snapshot when one is
    // stored for exactly that revision (cheap), else its proposed state, and with live production when the reader knows.
    const described = withProposalDescription(record, { baseState: this.snapshotStateAt(record.project, record.baseRev), ...context });
    // Lazy backfill: written back once the description used the real live-production answer, so later reads are stable.
    if (context.liveProduction !== undefined && this.proposalColumnsReady) {
      try {
        this.ctx.storage.sql.exec(
          "UPDATE proposals SET plain_summary_json = ?, risk_json = ? WHERE proposal_id = ? AND project = ?",
          JSON.stringify({ sentence: described.plainSummary, details: described.plainSummaryDetails }),
          JSON.stringify(described.risk),
          record.proposalId,
          record.project,
        );
      } catch (error) {
        console.error("proposal description not backfilled:", error instanceof Error ? error.message : error);
      }
    }
    return described;
  }

  /** The stored snapshot for exactly `revision` (revision 0 is the empty blueprint), or null: no replay. */
  private snapshotStateAt(project: string, revision: number): BlueprintState | null {
    if (revision === 0) return createEmptyBlueprint(project);
    try {
      const rows = this.ctx.storage.sql.exec<{ state_json: string }>("SELECT state_json FROM snapshots WHERE revision = ? LIMIT 1", revision).toArray();
      return rows[0] ? (JSON.parse(rows[0].state_json) as BlueprintState) : null;
    } catch {
      return null;
    }
  }

  /** Inserts a proposal with its description; when the description columns are missing, without them (described on read). */
  private insertProposalRow(values: unknown[], description: { plainSummary: string; plainSummaryDetails: string[]; risk: InboxRisk }): void {
    const base = "proposal_id, project, base_rev, actor_json, ops_json, summary, status, diff_json, proposed_state_json, proposed_readiness_json, created_at";
    if (this.proposalColumnsReady) {
      try {
        this.ctx.storage.sql.exec(
          `INSERT INTO proposals (${base}, plain_summary_json, risk_json) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          ...values,
          JSON.stringify({ sentence: description.plainSummary, details: description.plainSummaryDetails }),
          JSON.stringify(description.risk),
        );
        return;
      } catch (error) {
        if (!isMissingColumnError(error)) throw error;
        this.proposalColumnsReady = false;
      }
    }
    this.ctx.storage.sql.exec(`INSERT INTO proposals (${base}) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`, ...values);
  }

  /** Reads proposal rows with the description columns when they exist, and without them otherwise (never a 500). */
  private selectProposalRows(where: string, ...bindings: unknown[]): Array<Parameters<BlueprintDO["rowToProposalRecord"]>[0]> {
    type ProposalSqlRow = Parameters<BlueprintDO["rowToProposalRecord"]>[0];
    const base =
      "proposal_id, project, base_rev, actor_json, ops_json, summary, status, diff_json, proposed_state_json, proposed_readiness_json, created_at, reviewed_at, reviewed_by, rejection_reason, accepted_rev, accepted_op_ids_json";
    if (this.proposalColumnsReady) {
      try {
        return this.ctx.storage.sql.exec<ProposalSqlRow>(`SELECT ${base}, plain_summary_json, risk_json FROM proposals ${where}`, ...bindings).toArray();
      } catch (error) {
        if (!isMissingColumnError(error)) throw error;
        this.proposalColumnsReady = false;
      }
    }
    return this.ctx.storage.sql.exec<ProposalSqlRow>(`SELECT ${base} FROM proposals ${where}`, ...bindings).toArray();
  }

  public listProposals(project: string, statusFilter?: string, context: ProposalReadContext = {}): ProposalRecord[] {
    this.ensureTables();
    const rows = statusFilter
      ? this.selectProposalRows("WHERE project = ? AND status = ? ORDER BY created_at DESC, rowid DESC", project, statusFilter)
      : this.selectProposalRows("WHERE project = ? ORDER BY created_at DESC, rowid DESC", project);
    return rows.map((r) => this.rowToProposalRecord(r, context));
  }

  public getProposal(project: string, proposalId: string, context: ProposalReadContext = {}): ProposalRecord | null {
    this.ensureTables();
    const rows = this.selectProposalRows("WHERE project = ? AND proposal_id = ? LIMIT 1", project, proposalId);
    return rows[0] ? this.rowToProposalRecord(rows[0], context) : null;
  }

  public async acceptProposal(
    input: AcceptProposalInput,
  ): Promise<ApplyBatchOutcome | { ok: false; status: 404 | 409; error: { code: string; message: string } }> {
    this.ensureTables();
    const proposal = this.getProposal(input.project, input.proposalId);
    if (!proposal) {
      return {
        ok: false,
        status: 404,
        error: {
          code: "PROPOSAL_NOT_FOUND",
          message: `Proposal "${input.proposalId}" not found for project "${input.project}"`,
        },
      };
    }

    if (proposal.status !== "pending") {
      return {
        ok: false,
        status: 409,
        error: {
          code: "PROPOSAL_ALREADY_REVIEWED",
          message: `Proposal "${input.proposalId}" has already been reviewed (status: ${proposal.status})`,
        },
      };
    }

    const current = this.getProjectState(input.project);
    const evaluated = evaluateProposalSelection(
      current.state,
      withKeysOfAddedSteps(current.state, proposal.ops as Op[]),
      input.opIds,
      catalog,
      catalogNodeRegistry,
    );
    if (!evaluated.ok) {
      return {
        ok: false,
        status: 422,
        error: evaluated.error,
      };
    }

    const commitAuthor: AuthorAttribution = {
      ...proposal.actor,
      ...(input.reviewer.id ? { onBehalfOf: input.reviewer.id } : {}),
    };
    const commitSummary = evaluated.isPartial ? `${proposal.summary} (${evaluated.selectedOps.length}/${proposal.ops.length} ops accepted)` : proposal.summary;

    const nextStatus: ProposalStatus = evaluated.isPartial ? "partially_accepted" : "accepted";
    const reviewedAt = new Date().toISOString();

    // Always a change of its own (`builtHere`), also when its op ids were used before; recorded as accepted with it or not at all.
    const batchOutcome = await this.applyBatch(
      {
        project: input.project,
        ...(input.orgId !== undefined ? { orgId: input.orgId } : {}),
        ...(input.callerRole !== undefined ? { callerRole: input.callerRole } : {}),
        baseRevision: current.revision,
        author: commitAuthor,
        summary: commitSummary,
        // Story 6.13: the reviewer who accepts an imported API is the human who acknowledged its losses.
        ops: input.reviewer.id ? stampIntegrationApprover(evaluated.selectedOps, input.reviewer.id) : evaluated.selectedOps,
        mode: "apply",
      },
      {
        builtHere: true,
        onCommit: (revision) =>
          this.ctx.storage.sql.exec(
            `UPDATE proposals
             SET status = ?,
                 reviewed_at = ?,
                 reviewed_by = ?,
                 accepted_rev = ?,
                 accepted_op_ids_json = ?
             WHERE project = ? AND proposal_id = ?`,
            nextStatus,
            reviewedAt,
            JSON.stringify(input.reviewer),
            revision,
            JSON.stringify(evaluated.selectedOpIds),
            input.project,
            input.proposalId,
          ),
      },
    );

    if (!batchOutcome.ok) {
      return batchOutcome;
    }

    const updatedProposal = this.getProposal(input.project, input.proposalId) ?? {
      ...proposal,
      status: nextStatus,
      reviewedAt,
      reviewedBy: input.reviewer,
      acceptedRev: batchOutcome.data.revision,
      acceptedOpIds: evaluated.selectedOpIds,
    };

    this.broadcastProposalEvent(nextStatus, updatedProposal, batchOutcome.data.revision);

    return {
      ok: true,
      status: 200,
      data: {
        ...batchOutcome.data,
        status: nextStatus,
        proposalId: updatedProposal.proposalId,
        proposal: updatedProposal,
      },
    };
  }

  public async rejectProposal(input: RejectProposalInput): Promise<
    | {
        ok: true;
        status: 200;
        data: {
          project: string;
          revision: number;
          status: ProposalStatus;
          proposalId: string;
          proposal: ProposalRecord;
        };
      }
    | { ok: false; status: 404 | 409; error: { code: string; message: string } }
  > {
    this.ensureTables();
    const proposal = this.getProposal(input.project, input.proposalId);
    if (!proposal) {
      return {
        ok: false,
        status: 404,
        error: {
          code: "PROPOSAL_NOT_FOUND",
          message: `Proposal "${input.proposalId}" not found for project "${input.project}"`,
        },
      };
    }

    if (proposal.status !== "pending") {
      return {
        ok: false,
        status: 409,
        error: {
          code: "PROPOSAL_ALREADY_REVIEWED",
          message: `Proposal "${input.proposalId}" has already been reviewed (status: ${proposal.status})`,
        },
      };
    }

    const reviewedAt = new Date().toISOString();
    const reason = input.reason && input.reason.trim().length > 0 ? input.reason.trim() : null;

    this.ctx.storage.sql.exec(
      `UPDATE proposals
       SET status = 'rejected',
           reviewed_at = ?,
           reviewed_by = ?,
           rejection_reason = ?
       WHERE project = ? AND proposal_id = ?`,
      reviewedAt,
      JSON.stringify(input.reviewer),
      reason,
      input.project,
      input.proposalId,
    );

    const current = this.getProjectState(input.project);
    const updatedProposal = this.getProposal(input.project, input.proposalId) ?? {
      ...proposal,
      status: "rejected" as const,
      reviewedAt,
      reviewedBy: input.reviewer,
      rejectionReason: reason,
    };

    this.broadcastProposalEvent("rejected", updatedProposal, current.revision);

    return {
      ok: true,
      status: 200,
      data: {
        project: input.project,
        revision: current.revision,
        status: "rejected",
        proposalId: updatedProposal.proposalId,
        proposal: updatedProposal,
      },
    };
  }

  /** AD-8 (story 8.3): the sockets an Inbox event for `project` goes to: that project's only. */
  public inboxSockets(project: string): WebSocket[] {
    return openSockets(this.ctx, project);
  }

  /** Story 8.3: the DO-local record of approval expiry: the project it watches and the `expired` events already sent. */
  private ensureApprovalExpiryTables(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS approval_expiry_watch (
        project TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS approval_expiry_sent (
        approval_id TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Story 8.3: keeps the DO's alarm at the earliest `expires_at` of the project's open (pending, or approved and unused)
   * approval requests. Called after every approval write's Inbox event and by the alarm itself. Composes with any other
   * alarm duty: an earlier alarm already set is kept.
   */
  public async armApprovalExpiry(project: string, nowMs: number = Date.now()): Promise<number | null> {
    const db = this.env.STUDIO_DB;
    if (!db) return null;
    this.ensureApprovalExpiryTables();
    const seen = this.purges;
    // Written only with an alarm. When a purge ran while the approvals were read, they are read again (story 16.8).
    const wakeAt = async (atMs: number): Promise<number | null> => {
      if (seen !== this.purges) return this.armApprovalExpiry(project, nowMs);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO approval_expiry_watch (project) VALUES (?)", project);
      await this.scheduleAlarm(atMs);
      return atMs;
    };
    // Review fix 3: an open approval already past its expiry and not yet announced (one given back by releaseApproval
    // after its time ran out) is announced now.
    const due = await db
      .prepare(
        `SELECT id FROM studio_approval_requests
         WHERE project_id = ? AND status IN ('pending', 'approved') AND consumed_at IS NULL AND expires_at <= ? AND expires_at > ?
         ORDER BY expires_at ASC LIMIT 200`,
      )
      .bind(project, new Date(nowMs).toISOString(), new Date(nowMs - APPROVAL_EXPIRY_GRACE_MS).toISOString())
      .all<{ id: string }>();
    if (seen !== this.purges) return this.armApprovalExpiry(project, nowMs);
    const unsent = (due.results ?? []).some(
      (row) => this.ctx.storage.sql.exec("SELECT 1 FROM approval_expiry_sent WHERE approval_id = ? LIMIT 1", row.id).toArray().length === 0,
    );
    if (unsent) return wakeAt(nowMs);
    const next = await db
      .prepare(
        `SELECT MIN(expires_at) AS next FROM studio_approval_requests
         WHERE project_id = ? AND status IN ('pending', 'approved') AND consumed_at IS NULL AND expires_at > ?`,
      )
      .bind(project, new Date(nowMs).toISOString())
      .first<{ next: string | null }>();
    const nextMs = next?.next ? Date.parse(next.next) : Number.NaN;
    if (!Number.isFinite(nextMs)) return null;
    return wakeAt(nextMs);
  }

  /** Sets the alarm to `atMs` unless one is already set earlier (every duty re-checks its own time when it fires). */
  private async scheduleAlarm(atMs: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    // An alarm time already past is the one running now (or about to): it is replaced, not kept.
    if (current === null || current > atMs || current <= Date.now()) await this.ctx.storage.setAlarm(atMs);
  }

  /**
   * Story 8.3: sends `expired` once for each approval of the watched project that expired since (within a day's grace),
   * then re-arms for the next open one. The read side already derives "expired" from `expires_at`; this only announces it.
   */
  public async sweepExpiredApprovals(nowMs: number = Date.now()): Promise<string[]> {
    const db = this.env.STUDIO_DB;
    if (!db) return [];
    this.ensureApprovalExpiryTables();
    const nowIso = new Date(nowMs).toISOString();
    const graceIso = new Date(nowMs - APPROVAL_EXPIRY_GRACE_MS).toISOString();
    const projects = this.ctx.storage.sql.exec<{ project: string }>("SELECT project FROM approval_expiry_watch").toArray();
    const sent: string[] = [];
    for (const { project } of projects) {
      const rows = await db
        .prepare(
          `SELECT id, project_id, action, env, target, summary_json, expires_at FROM studio_approval_requests
           WHERE project_id = ? AND status IN ('pending', 'approved') AND consumed_at IS NULL AND expires_at <= ? AND expires_at > ?
           ORDER BY expires_at ASC LIMIT 200`,
        )
        .bind(project, nowIso, graceIso)
        .all<ExpiringApprovalRow>();
      for (const row of rows.results ?? []) {
        // Once per approval: the DO is single-threaded and the marker is written before the event goes out.
        const inserted = this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO approval_expiry_sent (approval_id, expires_at, sent_at) VALUES (?, ?, ?)",
          row.id,
          row.expires_at,
          nowIso,
        );
        if (inserted.rowsWritten === 0) continue;
        let summary: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.summary_json) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) summary = parsed as Record<string, unknown>;
        } catch {
          summary = {};
        }
        await emitInboxEvent(this, project, {
          kind: "approval",
          id: row.id,
          event: "expired",
          title: approvalInboxTitle(row.action, row.env || null, row.target || null),
          risk: classifyApprovalRisk({ action: row.action, env: row.env || null, summary }).level,
        });
        sent.push(row.id);
      }
      // A marker past the grace can never be needed again: its approval is out of the sweep's window.
      this.ctx.storage.sql.exec("DELETE FROM approval_expiry_sent WHERE expires_at <= ?", graceIso);
      await this.armApprovalExpiry(project, nowMs);
    }
    return sent;
  }

  /** The DO's alarm: runs every alarm duty (today: approval expiry, story 8.3). Each duty re-arms for its own next time. */
  async alarm(): Promise<void> {
    const seen = this.purges;
    try {
      await this.sweepExpiredApprovals();
      await this.ctx.storage.delete(ALARM_FAILURES_KEY);
    } catch (error) {
      if (seen !== this.purges && (await this.holdsNothing())) return; // Its project was deleted meanwhile: an empty object sets no alarm.
      console.error("approval expiry sweep failed:", error instanceof Error ? error.message : error);
      // Review fix 4: try again with a bounded backoff (1 min, 5 min, 15 min, then hourly) rather than lose the events.
      const failures = ((await this.ctx.storage.get<number>(ALARM_FAILURES_KEY)) ?? 0) + 1;
      await this.ctx.storage.put(ALARM_FAILURES_KEY, failures);
      await this.scheduleAlarm(Date.now() + alarmRetryDelayMs(failures));
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const project = url.searchParams.get("project") ?? "default-project";
    if (request.method === "GET" && url.pathname === "/head") return Response.json(this.head());
    this.ensureTables();
    const callerOrgHeader = request.headers.get("x-studio-org-id")?.trim();

    if (callerOrgHeader && url.pathname !== "/init" && url.pathname !== "/seed") {
      const existingMeta = this.getProjectState(project);
      if (existingMeta.orgId && existingMeta.orgId !== callerOrgHeader) {
        return Response.json(
          {
            error: {
              code: "FORBIDDEN_ORG",
              message: "Access denied: project belongs to another organization",
            },
          },
          { status: 403 },
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/init") {
      const body = (await request.json().catch(() => ({}))) as {
        project?: string;
        orgId?: string;
      };
      const targetProject = body.project ?? project;
      const refused = await this.refuseWrite({ ...body, project: targetProject });
      if (refused) return refused;
      const initialized = this.initProject(targetProject, body.orgId);
      return Response.json(initialized, { status: 200 });
    }

    // Its project was deleted (or its slug has just been claimed by a new project): everything this object holds goes,
    // alarm included, and its sockets are closed. Refused while the slug belongs to a project other than the fresh claim
    // of `claimedByOrgId`. The check and the wipe run with no other request in between (see project-purge.ts).
    if (request.method === "POST" && url.pathname === "/purge") {
      this.purges += 1;
      this.uniqueId = null;
      this.socketCloses += 1;
      const body = (await request.json().catch(() => ({}))) as { project?: string; claimedByOrgId?: string | null };
      const targetProject = body.project ?? project;
      // A fresh slug (the usual case at project create) has nothing here to purge: answered at once, with no lock and no
      // D1 read.
      if (await this.holdsNothing()) return Response.json({ ok: true, project: targetProject, purged: false }, { status: 200 });
      // The callback never throws (a throw there resets the object): a failure is answered as a 503.
      return this.ctx.blockConcurrencyWhile(async () => {
        try {
          const db = this.env.STUDIO_DB;
          if (db) {
            const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(targetProject).first<{ org_id: string }>();
            if (row && row.org_id !== (body.claimedByOrgId ?? undefined)) {
              return Response.json(
                { error: { code: "PROJECT_STILL_EXISTS", message: `Project "${targetProject}" exists; its state is not purged` } },
                { status: 409 },
              );
            }
          }
          await this.purgeAllState();
          return Response.json({ ok: true, project: targetProject }, { status: 200 });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return Response.json({ error: { code: "PURGE_FAILED", message } }, { status: 503 });
        }
      });
    }

    if (request.method === "GET" && url.pathname === API_ADDRESSES_PATH) {
      const { state } = this.getProjectState(url.searchParams.get("project") ?? "");
      return Response.json({ now: addressesIn(state), atUpgrade: addressesAtUpgrade(this.ctx.storage.sql) });
    }

    if (request.method === "GET" && url.pathname === "/state") {
      const revParam = url.searchParams.get("revision");
      if (revParam !== null) {
        const revNum = Number(revParam);
        if (!Number.isInteger(revNum) || revNum < 0) {
          return Response.json({ error: { code: "INVALID_REVISION", message: "revision must be a non-negative integer" } }, { status: 400 });
        }
        const historical = this.getStateAtRevision(project, revNum);
        if (!historical) {
          return Response.json({ error: { code: "REVISION_NOT_FOUND", message: `revision ${revNum} not found` } }, { status: 404 });
        }
        return Response.json(historical, { status: 200 });
      }
      return Response.json(this.getProjectState(project), { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/summary") {
      return Response.json(this.getSummary(project), { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/revisions") {
      const limitParam = url.searchParams.get("limit");
      const beforeParam = url.searchParams.get("beforeRevision");

      let limit: number | undefined;
      if (limitParam !== null) {
        const parsedLimit = Number(limitParam);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
          return Response.json({ error: { code: "INVALID_LIMIT", message: "limit must be a positive integer" } }, { status: 400 });
        }
        limit = parsedLimit;
      }

      let beforeRevision: number | undefined;
      if (beforeParam !== null) {
        const parsedBefore = Number(beforeParam);
        if (!Number.isInteger(parsedBefore) || parsedBefore < 1) {
          return Response.json(
            {
              error: {
                code: "INVALID_BEFORE_REVISION",
                message: "beforeRevision must be a positive integer",
              },
            },
            { status: 400 },
          );
        }
        beforeRevision = parsedBefore;
      }

      return Response.json(
        this.listRevisions(project, {
          ...(limit !== undefined ? { limit } : {}),
          ...(beforeRevision !== undefined ? { beforeRevision } : {}),
        }),
        { status: 200 },
      );
    }

    if (request.method === "GET" && url.pathname === "/diff") {
      const fromParam = url.searchParams.get("from");
      const toParam = url.searchParams.get("to");
      if (fromParam === null || toParam === null) {
        return Response.json(
          {
            error: {
              code: "INVALID_DIFF_PARAMS",
              message: "from and to query parameters are required",
            },
          },
          { status: 400 },
        );
      }

      const fromRev = Number(fromParam);
      const toRev = Number(toParam);
      if (!Number.isInteger(fromRev) || fromRev < 0 || !Number.isInteger(toRev) || toRev < 0) {
        return Response.json(
          {
            error: {
              code: "INVALID_DIFF_PARAMS",
              message: "from and to must be non-negative integers",
            },
          },
          { status: 400 },
        );
      }

      const diffResult = this.getDiff(project, fromRev, toRev);
      if (!diffResult.ok) {
        return Response.json({ error: diffResult.error }, { status: diffResult.status });
      }
      return Response.json(diffResult.data, { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/snapshots") {
      return Response.json({ snapshots: this.getSnapshots() }, { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/proposals") {
      const proposalId = url.searchParams.get("proposalId");
      // Story 8.2: studio-api says whether production is live, so an old proposal is described (and backfilled) with it.
      const live = url.searchParams.get("liveProduction");
      const readContext: ProposalReadContext = live === "1" ? { liveProduction: true } : live === "0" ? { liveProduction: false } : {};
      if (proposalId) {
        const proposal = this.getProposal(project, proposalId, readContext);
        if (!proposal) {
          return Response.json(
            {
              error: {
                code: "PROPOSAL_NOT_FOUND",
                message: `Proposal "${proposalId}" not found`,
              },
            },
            { status: 404 },
          );
        }
        return Response.json({ project, proposal }, { status: 200 });
      }
      const statusFilter = url.searchParams.get("status") ?? undefined;
      return Response.json({ project, proposals: this.listProposals(project, statusFilter, readContext) }, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/proposals") {
      const body = (await request.json()) as ApplyOpsInput;
      const role = request.headers.get("x-studio-caller-role") ?? body.callerRole;
      if (role === "viewer") {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Viewer role cannot mutate project" } }, { status: 403 });
      }
      const refused = await this.refuseWrite(body, () => this.applyBatch({ ...body, mode: "propose", dryRun: true }));
      if (refused) return refused;
      const result = await this.applyBatch({ ...body, mode: "propose" });
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(result.data, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/proposals/accept") {
      const body = (await request.json()) as AcceptProposalInput;
      const role = request.headers.get("x-studio-caller-role") ?? body.callerRole;
      if (role === "viewer") {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Viewer role cannot mutate project" } }, { status: 403 });
      }
      const refused = await this.refuseWrite({ project: body.project, ...(body.orgId !== undefined ? { orgId: body.orgId } : {}) });
      if (refused) return refused;
      const result = await this.acceptProposal(body);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(result.data, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/proposals/reject") {
      const body = (await request.json()) as RejectProposalInput;
      const role = request.headers.get("x-studio-caller-role") ?? body.callerRole;
      if (role === "viewer") {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Viewer role cannot mutate project" } }, { status: 403 });
      }
      const refused = await this.refuseWrite({ project: body.project, ...(body.orgId !== undefined ? { orgId: body.orgId } : {}) });
      if (refused) return refused;
      const result = await this.rejectProposal(body);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(result.data, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/ops") {
      const body = (await request.json()) as ApplyOpsInput;
      const role = request.headers.get("x-studio-caller-role") ?? body.callerRole;
      if (role === "viewer") {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Viewer role cannot mutate project" } }, { status: 403 });
      }
      const refused = await this.refuseWrite(body, () => this.applyBatch({ ...body, dryRun: true }));
      if (refused) return refused;
      const result = await this.applyBatch(body);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(result.data, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/revert") {
      const body = (await request.json()) as RevertInput;
      const role = request.headers.get("x-studio-caller-role") ?? body.callerRole;
      if (role === "viewer") {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Viewer role cannot mutate project" } }, { status: 403 });
      }
      const refused = await this.refuseWrite({ project: body.project, ...(body.orgId !== undefined ? { orgId: body.orgId } : {}) });
      if (refused) return refused;
      const result = await this.revertToRevision(body);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(
        {
          ...result.data,
          revertedToRevision: body.targetRevision,
        },
        { status: 200 },
      );
    }

    if (request.method === "GET" && url.pathname === "/export-part") return answerBlueprintPart(this.ctx.storage.sql, url.searchParams);

    if (request.method === "GET" && url.pathname === "/export") {
      const revParam = url.searchParams.get("revision");
      let revision: number | undefined;
      if (revParam !== null) {
        const parsedRev = Number(revParam);
        if (!Number.isInteger(parsedRev) || parsedRev < 0) {
          return Response.json(
            {
              error: {
                code: "INVALID_REVISION",
                message: "revision must be a non-negative integer",
              },
            },
            { status: 400 },
          );
        }
        revision = parsedRev;
      }

      const exportRes = this.exportBundle(project, revision);
      if (!exportRes.ok) {
        return Response.json({ error: exportRes.error }, { status: exportRes.status });
      }
      return Response.json(exportRes.data, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/import") {
      const body = (await request.json()) as ImportBundleInput;
      const role = request.headers.get("x-studio-caller-role") ?? body.callerRole;
      if (role === "viewer") {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Viewer role cannot mutate project" } }, { status: 403 });
      }
      const refused = await this.refuseWrite(body, () => this.importBundle({ ...body, dryRun: true }));
      if (refused) return refused;
      const result = await this.importBundle(body);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(result.data, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/seed") {
      this.ensureTables();
      const body = (await request.json()) as {
        project: string;
        state: BlueprintState;
        revision?: number;
      };
      const seedRev = body.revision ?? 1;
      const seedHash = semanticHash(body.state);
      const nowIso = new Date().toISOString();
      const stateJson = JSON.stringify(body.state);
      this.ctx.storage.sql.exec("DELETE FROM revisions");
      this.ctx.storage.sql.exec("DELETE FROM snapshots");
      this.ctx.storage.sql.exec("DELETE FROM committed_ops");
      this.ctx.storage.sql.exec(
        `INSERT INTO project_meta (project_id, org_id, current_revision, current_state, semantic_hash, updated_at)
         VALUES (?, 'org_default', ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           current_revision = excluded.current_revision,
           current_state = excluded.current_state,
           semantic_hash = excluded.semantic_hash,
           updated_at = excluded.updated_at`,
        body.project,
        seedRev,
        stateJson,
        seedHash,
        nowIso,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO revisions (
          revision, parent_revision, author_type, author_id, summary, ops_json, inverse_ops_json, semantic_hash, created_at
        ) VALUES (?, ?, 'human', 'eval:seed', 'Seed evaluation blueprint', '[]', '[]', ?, ?)`,
        seedRev,
        Math.max(0, seedRev - 1),
        seedHash,
        nowIso,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO snapshots (revision, state_json, semantic_hash, created_at) VALUES (?, ?, ?, ?)`,
        seedRev,
        stateJson,
        seedHash,
        nowIso,
      );
      return Response.json({ revision: seedRev, semanticHash: seedHash }, { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/ws") {
      const upgradeHeader = request.headers.get("Upgrade");
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
        return Response.json(
          {
            error: {
              code: "UPGRADE_REQUIRED",
              message: "Expected Upgrade: websocket header",
            },
          },
          { status: 426 },
        );
      }

      const sinceParam = url.searchParams.get("sinceRevision");
      let sinceRevision: number | undefined;
      if (sinceParam !== null) {
        const parsedSince = Number(sinceParam);
        if (!Number.isInteger(parsedSince) || parsedSince < 0) {
          return Response.json(
            {
              error: {
                code: "INVALID_REVISION",
                message: "sinceRevision must be a non-negative integer",
              },
            },
            { status: 400 },
          );
        }
        sinceRevision = parsedSince;
      }

      // Story 11.15: the socket is also tagged with the person it was opened for (studio-api passes the verified caller's
      // user id) and with their MCP token if one opened it, so losing either can close it. Tags survive hibernation.
      const idParam = (name: string) => {
        const value = url.searchParams.get(name);
        return value !== null && SOCKET_ID_PATTERN.test(value) ? value : null;
      };
      const holder = { userId: idParam("userId"), tokenId: idParam("tokenId"), sessionId: url.searchParams.get("sessionId") };
      let until: number | undefined;
      // Checked here again: the access may have ended since studio-api let the request in. A close that ran during the
      // check could not see this socket yet, so the check is then made again; nothing is awaited between it and the accept.
      if (holder.userId !== null || holder.tokenId !== null) {
        let seenCloses: number;
        do {
          seenCloses = this.socketCloses;
          const held = await mayHoldSocket(this.env.STUDIO_DB, project, holder);
          until = held.until;
          if (!held.ok) {
            return Response.json({ error: { code: "FORBIDDEN_PROJECT", message: "Access denied: this access to the project has ended" } }, { status: 403 });
          }
        } while (seenCloses !== this.socketCloses);
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, [
        project,
        ...(holder.userId !== null ? [socketUserTag(holder.userId)] : []),
        ...(holder.tokenId !== null ? [socketTokenTag(holder.tokenId)] : []),
        ...(holder.sessionId !== null ? [socketSessionTag(holder.sessionId)] : []),
      ]);
      server.serializeAttachment({
        project,
        ...(holder.userId !== null ? { userId: holder.userId } : {}),
        ...(holder.tokenId !== null ? { tokenId: holder.tokenId } : {}),
        ...(until !== undefined ? { until } : {}),
      });

      const current = this.getProjectState(project);
      server.send(
        JSON.stringify({
          type: "connected",
          project,
          currentRevision: current.revision,
          semanticHash: current.semanticHash,
          readiness: current.readiness,
        }),
      );

      if (sinceRevision !== undefined && sinceRevision < current.revision) {
        const missedRows = this.ctx.storage.sql
          .exec<{
            revision: number;
            parent_revision: number;
            author_type: "human" | "agent";
            author_id: string;
            author_client: string | null;
            author_on_behalf_of: string | null;
            summary: string;
            ops_json: string;
            semantic_hash: string;
            created_at: string;
          }>(
            `SELECT revision, parent_revision, author_type, author_id, author_client, author_on_behalf_of, summary, ops_json, semantic_hash, created_at
             FROM revisions
             WHERE revision > ? AND revision <= ?
             ORDER BY revision ASC`,
            sinceRevision,
            current.revision,
          )
          .toArray();

        const revisions = missedRows.map((row) => ({
          revision: Number(row.revision),
          parentRevision: Number(row.parent_revision),
          ops: JSON.parse(row.ops_json) as Op[],
          author: {
            type: row.author_type,
            id: row.author_id,
            ...(row.author_client ? { client: row.author_client } : {}),
            ...(row.author_on_behalf_of ? { onBehalfOf: row.author_on_behalf_of } : {}),
          },
          summary: row.summary,
          semanticHash: row.semantic_hash,
          timestamp: row.created_at,
        }));

        server.send(
          JSON.stringify({
            type: "catchup",
            fromRevision: sinceRevision,
            toRevision: current.revision,
            revisions,
          }),
        );
      }

      return createWebSocketUpgradeResponse(client);
    }

    if (request.method === "POST" && url.pathname === "/telemetry") {
      const body = (await request.json()) as TelemetryWebhookPayload & { project?: string; orgId?: string; uniqueId?: string };
      const targetProject = body.project ?? project;
      const refused =
        (await this.refuseWrite({ project: targetProject, ...(body.orgId !== undefined ? { orgId: body.orgId } : {}) })) ??
        (await this.refuseLaterProject(targetProject, body.uniqueId));
      if (refused) return refused;
      const result = this.ingestTelemetry(targetProject, body);
      return Response.json(result, { status: 200 });
    }

    if (request.method === "DELETE" && url.pathname === "/telemetry/old") {
      this.ensureTables();
      return Response.json({ more: deleteOldCopies(this.ctx.storage, (await request.json()) as RunCutoffs) });
    }

    if (request.method === "GET" && url.pathname === "/telemetry") {
      const runIdParam = url.searchParams.get("runId") ?? undefined;
      return Response.json(this.listTelemetry(project, runIdParam), { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/pins") {
      const workflowId = url.searchParams.get("workflowId") ?? undefined;
      if (workflowId) {
        return Response.json(
          {
            project,
            workflowId,
            pinnedOutputs: this.getWorkflowPinnedOutputs(workflowId),
          },
          { status: 200 },
        );
      }
      return Response.json(
        {
          project,
          pinnedOutputsByWorkflow: this.getAllPinnedOutputs(),
        },
        { status: 200 },
      );
    }

    if (request.method === "PUT" && url.pathname === "/pins") {
      const body = (await request.json()) as {
        project?: string;
        orgId?: string;
        uniqueId?: string;
        workflowId: string;
        nodeId: string;
        output: unknown;
        sourceRunId?: string | null;
        pinnedAt?: string;
      };
      const refused =
        (await this.refuseWrite({ project: body.project ?? project, ...(body.orgId !== undefined ? { orgId: body.orgId } : {}) })) ??
        (await this.refuseLaterProject(body.project ?? project, body.uniqueId));
      if (refused) return refused;
      const pin = this.setPinnedOutput(body.workflowId, body.nodeId, {
        output: body.output,
        sourceRunId: body.sourceRunId ?? null,
        ...(body.pinnedAt ? { pinnedAt: body.pinnedAt } : {}),
      });
      return Response.json(
        {
          ok: true,
          project: body.project ?? project,
          workflowId: body.workflowId,
          nodeId: body.nodeId,
          pin,
          pinnedOutputs: this.getWorkflowPinnedOutputs(body.workflowId),
        },
        { status: 200 },
      );
    }

    if (request.method === "DELETE" && url.pathname === "/pins") {
      const workflowId = url.searchParams.get("workflowId") ?? "";
      const nodeId = url.searchParams.get("nodeId") ?? "";
      const orgId = url.searchParams.get("orgId");
      const refused =
        (await this.refuseWrite({ project, ...(orgId !== null ? { orgId } : {}) })) ??
        (await this.refuseLaterProject(project, url.searchParams.get("uniqueId") ?? undefined));
      if (refused) return refused;
      if (workflowId && nodeId) {
        this.deletePinnedOutput(workflowId, nodeId);
      }
      return Response.json(
        {
          ok: true,
          project,
          workflowId,
          nodeId,
          pinnedOutputs: workflowId ? this.getWorkflowPinnedOutputs(workflowId) : {},
        },
        { status: 200 },
      );
    }

    // Story 11.15: a person was removed from the project's org, or MCP tokens were revoked: every socket opened for them
    // closes now. Counted first, so a socket whose access is being checked right now is checked again.
    if (request.method === "POST" && url.pathname === "/close-sockets") {
      const body = ((await request.json().catch(() => null)) ?? {}) as { userId?: unknown; tokenIds?: unknown; sessionIds?: unknown; all?: unknown };
      const isId = (value: unknown): value is string => typeof value === "string" && SOCKET_ID_PATTERN.test(value);
      const tokenIds = Array.isArray(body.tokenIds) ? body.tokenIds : [];
      const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
      if (
        (body.all !== true && !(body.userId === undefined ? tokenIds.length + sessionIds.length > 0 : isId(body.userId))) ||
        ![...tokenIds, ...sessionIds].every(isId)
      ) {
        return Response.json({ error: { code: "VALIDATION_FAILED", message: "Expected a user id, token ids or session ids" } }, { status: 400 });
      }
      this.socketCloses += 1;
      const closing = new Map<WebSocket, string>();
      if (body.all === true) for (const ws of this.ctx.getWebSockets()) closing.set(ws, "project deleted");
      for (const tokenId of tokenIds) for (const ws of this.ctx.getWebSockets(socketTokenTag(tokenId))) closing.set(ws, "token revoked");
      for (const sessionId of sessionIds) for (const ws of this.ctx.getWebSockets(socketSessionTag(sessionId))) closing.set(ws, "signed out");
      if (isId(body.userId)) for (const ws of this.ctx.getWebSockets(socketUserTag(body.userId))) closing.set(ws, "membership removed");
      let closedCount = 0;
      for (const [ws, reason] of closing) {
        try {
          ws.close(MEMBER_REMOVED_CLOSE_CODE, reason);
          closedCount += 1;
        } catch {
          // Already closed.
        }
      }
      return Response.json({ ok: true, closedCount }, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/inbox-broadcast") {
      // AD-8: an Inbox event from studio-api's emitInboxEvent. Only the frame's allowed fields are sent on, to this
      // project's sockets only. An approval event also re-arms the expiry alarm.
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const frame = inboxFrameOf(project, body);
      if (!frame) {
        return Response.json({ error: { code: "INVALID_INBOX_EVENT", message: "Expected kind, id and event" } }, { status: 400 });
      }
      const broadcastedCount = deliverInboxFrame(this.inboxSockets(project), frame);
      this.inboxFrameSent(frame);
      if (frame.kind === "approval") {
        // Review fix 2: answered first; the alarm is armed after (a slow STUDIO_DB never holds the caller).
        void this.armApprovalExpiry(project).catch((error: unknown) => {
          console.error("approval expiry alarm not armed:", error instanceof Error ? error.message : error);
        });
      }
      return Response.json({ ok: true, project, broadcastedCount }, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/agent-broadcast") {
      // Story 11.24: an agent-connected frame from studio-api's emitAgentConnected. The frame is rebuilt from its allowed
      // fields only (token id, agent name, the org for the Agents list key) and sent to this project's sockets only.
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const frame = agentConnectedFrameOf(project, body);
      if (!frame) {
        return Response.json({ error: { code: "INVALID_AGENT_EVENT", message: "Expected orgId, id and name" } }, { status: 400 });
      }
      const broadcastedCount = deliverAgentFrame(this.inboxSockets(project), frame);
      return Response.json({ ok: true, project, broadcastedCount }, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/deploy-broadcast") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const frame = {
        type: "deploy" as const,
        project,
        ...body,
        timestamp: typeof body.timestamp === "string" ? body.timestamp : new Date().toISOString(),
      };
      const serialized = JSON.stringify(frame);
      const sockets = openSockets(this.ctx, project);
      const allSockets = sockets.length > 0 ? sockets : openSockets(this.ctx);
      let broadcastedCount = 0;
      for (const ws of allSockets) {
        try {
          ws.send(serialized);
          broadcastedCount += 1;
        } catch {
          // Ignore closed socket errors
        }
      }
      return Response.json({ ok: true, project, broadcastedCount, frame }, { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/log-broadcast") {
      const body = (await request.json().catch(() => ({}))) as {
        envName?: string;
        entry?: unknown;
        entries?: unknown[];
        orgId?: string;
        uniqueId?: string;
      };
      const refused =
        (body.orgId === undefined ? null : await this.refuseWrite({ project, orgId: body.orgId })) ?? (await this.refuseLaterProject(project, body.uniqueId));
      if (refused) return refused;
      const entries = Array.isArray(body.entries) ? body.entries : body.entry ? [body.entry] : [];
      const envName = typeof body.envName === "string" ? body.envName : "preview";
      const sockets = openSockets(this.ctx, project);
      const allSockets = sockets.length > 0 ? sockets : openSockets(this.ctx);
      let broadcastedCount = 0;
      const frames: Array<Record<string, unknown>> = [];
      for (const entry of entries) {
        const frame = {
          type: "log" as const,
          project,
          envName,
          entry,
        };
        frames.push(frame);
        const serialized = JSON.stringify(frame);
        for (const ws of allSockets) {
          try {
            ws.send(serialized);
            broadcastedCount += 1;
          } catch {
            // Ignore closed socket errors
          }
        }
      }
      return Response.json({ ok: true, project, envName, broadcastedCount, frames }, { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/sqlite-dump") {
      this.ensureTables();
      return Response.json(
        {
          project,
          project_meta: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM project_meta").toArray(),
          revisions: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM revisions ORDER BY revision ASC").toArray(),
          snapshots: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM snapshots ORDER BY revision ASC").toArray(),
          committed_ops: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM committed_ops").toArray(),
          telemetry_runs: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM telemetry_runs").toArray(),
          telemetry_events: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM telemetry_events ORDER BY seq ASC").toArray(),
          pinned_outputs: this.ctx.storage.sql.exec<Record<string, unknown>>("SELECT * FROM pinned_outputs").toArray(),
        },
        { status: 200 },
      );
    }

    return Response.json({ error: { code: "NOT_FOUND", message: "Unknown DO route" } }, { status: 404 });
  }

  public ingestTelemetry(
    project: string,
    payload: TelemetryWebhookPayload,
  ): {
    ok: true;
    project: string;
    ingestedEvents: number;
    broadcastedCount: number;
    frames: TelemetryWsFrame[];
  } {
    this.ensureTables();
    const run = payload.run;
    if (run) {
      this.ctx.storage.sql.exec(
        `INSERT INTO telemetry_runs (
          run_id, workflow_id, revision, trigger_type, workspace_id, status, duration_ms, retries, retry_of_run_id, error_stack, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          duration_ms = excluded.duration_ms,
          retries = excluded.retries,
          error_stack = excluded.error_stack,
          ended_at = excluded.ended_at`,
        run.runId,
        run.workflowId,
        run.revision,
        run.triggerType ?? "manual",
        run.workspaceId ?? STUDIO_PREVIEW_WORKSPACE,
        run.status,
        run.durationMs,
        run.retries ?? 0,
        run.retryOfRunId ?? null,
        run.errorStack ?? null,
        run.startedAt,
        run.endedAt ?? null,
      );
      if (payload.envName) this.ctx.storage.sql.exec("UPDATE telemetry_runs SET env_name = ? WHERE run_id = ?", payload.envName, run.runId);
    }

    const events = payload.events ?? [];
    const frames: TelemetryWsFrame[] = [];
    const sockets = openSockets(this.ctx, project);
    const allSockets = sockets.length > 0 ? sockets : openSockets(this.ctx);
    let broadcastedCount = 0;

    for (const ev of events) {
      this.ctx.storage.sql.exec(
        `INSERT INTO telemetry_events (
          event_id, run_id, workflow_id, revision, node_id, status, duration_ms, retries, input_preview, output_preview, error_stack, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO UPDATE SET
          status = excluded.status,
          duration_ms = excluded.duration_ms,
          retries = excluded.retries,
          input_preview = excluded.input_preview,
          output_preview = excluded.output_preview,
          error_stack = excluded.error_stack`,
        ev.eventId,
        ev.runId,
        ev.workflowId,
        ev.revision,
        ev.nodeId,
        ev.status,
        ev.durationMs,
        ev.retries ?? 0,
        ev.inputPreview,
        ev.outputPreview,
        ev.errorStack ?? null,
        ev.createdAt,
      );

      const frame: TelemetryWsFrame = {
        type: "telemetry",
        project,
        rev: ev.revision,
        runId: ev.runId,
        workflowId: ev.workflowId,
        nodeId: ev.nodeId,
        status: ev.status,
        durationMs: ev.durationMs,
        retries: ev.retries ?? 0,
        inputPreview: ev.inputPreview,
        outputPreview: ev.outputPreview,
        errorStack: ev.errorStack ?? null,
        ...(run?.status ? { runStatus: run.status } : {}),
        timestamp: ev.createdAt,
      };
      frames.push(frame);
      const serialized = JSON.stringify(frame);
      for (const ws of allSockets) {
        try {
          ws.send(serialized);
          broadcastedCount += 1;
        } catch {
          // Ignore closed socket errors
        }
      }
    }

    const logs = payload.logs ?? [];
    for (const logEntry of logs) {
      const logFrame = {
        type: "log" as const,
        project,
        envName: logEntry.envName ?? "preview",
        entry: logEntry,
      };
      const serialized = JSON.stringify(logFrame);
      for (const ws of allSockets) {
        try {
          ws.send(serialized);
          broadcastedCount += 1;
        } catch {
          // Ignore closed socket errors
        }
      }
    }

    return {
      ok: true,
      project,
      ingestedEvents: events.length,
      broadcastedCount,
      frames,
    };
  }

  public listTelemetry(
    project: string,
    runId?: string,
  ): {
    project: string;
    runs: RunRecord[];
    events: StepEvent[];
  } {
    this.ensureTables();
    const runRows = this.ctx.storage.sql
      .exec<{
        run_id: string;
        workflow_id: string;
        revision: number;
        trigger_type: string;
        workspace_id: string;
        status: RunRecord["status"];
        duration_ms: number;
        retries: number;
        retry_of_run_id: string | null;
        error_stack: string | null;
        started_at: string;
        ended_at: string | null;
      }>("SELECT * FROM telemetry_runs ORDER BY started_at DESC LIMIT 100")
      .toArray();

    const runs: RunRecord[] = runRows.map((r) => ({
      runId: r.run_id,
      workflowId: r.workflow_id,
      revision: Number(r.revision),
      triggerType: r.trigger_type,
      workspaceId: r.workspace_id,
      status: r.status,
      durationMs: Number(r.duration_ms),
      retries: Number(r.retries ?? 0),
      retryOfRunId: r.retry_of_run_id,
      errorStack: r.error_stack,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    }));

    const eventRows = runId
      ? this.ctx.storage.sql
          .exec<{
            seq: number;
            event_id: string;
            run_id: string;
            workflow_id: string;
            revision: number;
            node_id: string;
            status: StepEvent["status"];
            duration_ms: number;
            retries: number;
            input_preview: string;
            output_preview: string;
            error_stack: string | null;
            created_at: string;
            run_workspace_id: string | null;
          }>(
            "SELECT e.*, r.workspace_id AS run_workspace_id FROM telemetry_events e LEFT JOIN telemetry_runs r ON r.run_id = e.run_id WHERE e.run_id = ? ORDER BY e.seq ASC",
            runId,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<{
            seq: number;
            event_id: string;
            run_id: string;
            workflow_id: string;
            revision: number;
            node_id: string;
            status: StepEvent["status"];
            duration_ms: number;
            retries: number;
            input_preview: string;
            output_preview: string;
            error_stack: string | null;
            created_at: string;
            run_workspace_id: string | null;
          }>(
            "SELECT e.*, r.workspace_id AS run_workspace_id FROM telemetry_events e LEFT JOIN telemetry_runs r ON r.run_id = e.run_id ORDER BY e.seq ASC LIMIT 500",
          )
          .toArray();

    const events: StepEvent[] = eventRows.map((e) => ({
      eventId: e.event_id,
      runId: e.run_id,
      workflowId: e.workflow_id,
      revision: Number(e.revision),
      workspaceId: e.run_workspace_id ?? "",
      nodeId: e.node_id,
      status: e.status,
      durationMs: Number(e.duration_ms),
      retries: Number(e.retries ?? 0),
      inputPreview: e.input_preview,
      outputPreview: e.output_preview,
      errorStack: e.error_stack,
      createdAt: e.created_at,
      cursor: Number(e.seq),
    }));

    return { project, runs, events };
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      try {
        ws.send(
          JSON.stringify({
            type: "error",
            code: "BAD_MESSAGE",
            message: "WebSocket frame must be valid JSON",
          }),
        );
      } catch {
        // Ignore send errors on closed sockets
      }
      return;
    }

    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && (parsed as { type?: unknown }).type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // Ignore send errors on closed sockets
      }
      return;
    }

    try {
      ws.send(
        JSON.stringify({
          type: "error",
          code: "BAD_MESSAGE",
          message: 'Unsupported WebSocket message type; expected { type: "ping" }',
        }),
      );
    } catch {
      // Ignore send errors on closed sockets
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      try {
        ws.close(1000, "closed");
      } catch {
        // Ignore if already closed
      }
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore if already closed
    }
  }

  public exportBundle(
    project: string,
    revision?: number,
  ):
    | { ok: true; status: 200; data: BlueprintBundle }
    | { ok: false; status: 404; error: { code: string; message: string } }
    | {
        ok: false;
        status: 422;
        error: { code: "VALIDATION_FAILED"; issues: BlueprintValidationError[] };
      } {
    this.ensureTables();
    const snapshot = revision !== undefined ? this.getStateAtRevision(project, revision) : this.getProjectState(project);

    if (!snapshot) {
      return {
        ok: false,
        status: 404,
        error: {
          code: "REVISION_NOT_FOUND",
          message: `revision ${revision} not found`,
        },
      };
    }

    try {
      const bundle = exportBlueprintBundle(snapshot.state, {
        revision: snapshot.revision,
        semanticHash: snapshot.semanticHash,
      });
      return {
        ok: true,
        status: 200,
        data: bundle,
      };
    } catch (err) {
      if (err instanceof BlueprintExportError) {
        return {
          ok: false,
          status: 422,
          error: {
            code: "VALIDATION_FAILED",
            issues: err.issues,
          },
        };
      }
      throw err;
    }
  }

  public async importBundle(input: ImportBundleInput): Promise<ApplyBatchOutcome> {
    this.ensureTables();
    const parsed = parseBlueprintBundle(input.bundle, {
      targetProject: input.project,
      catalog,
    });

    if (!parsed.ok) {
      return {
        ok: false,
        status: 422,
        error: {
          code: "VALIDATION_FAILED",
          issues: parsed.errors,
        },
      };
    }

    const reserved = reservedNameRefusal((parsed.state.secretRefs ?? []).map((r) => r.secretName));
    if (reserved) return reserved;

    const saved = parsed.state.secretRefs.length > 0 ? await savedKeyNames(this.env.STUDIO_DB, input.project) : new Set<string>();
    const current = this.getProjectState(input.project);
    // As in revertToRevision: nothing is awaited from here to the commit.
    const moved = approvedRevisionConflict(input.approvedRevision, current);
    if (moved) return moved;
    if (input.mode === "create" && current.revision > 0) {
      return {
        ok: false,
        status: 409,
        error: {
          code: "CONFLICT",
          message: `Project "${input.project}" already exists at revision ${current.revision}; use mode="replace" to overwrite`,
          baseRevision: 0,
          currentRevision: current.revision,
          conflicts: [],
          currentState: current.state,
          interveningOps: [],
        },
      };
    }

    const nextRevision = current.revision + 1;
    // An import attaches no saved key by itself: it keeps those its bricks and steps already have here.
    const imported = { ...parsed.state, secretRefs: keysKeptByImport(parsed.state, current.state, saved) };
    const ops = buildImportOps(imported, current.revision > 0 ? current.state : undefined, `import-r${nextRevision}`);

    return this.applyBatch(
      {
        project: input.project,
        ...(input.orgId !== undefined ? { orgId: input.orgId } : {}),
        ...(input.callerRole !== undefined ? { callerRole: input.callerRole } : {}),
        baseRevision: current.revision,
        author: input.author,
        summary: "Import blueprint bundle",
        ops,
        ...(input.dryRun ? { dryRun: true } : {}),
      },
      { builtHere: true, exact: true },
    );
  }
}
