import type { ComposedWorkerParts } from "../kit/upload-parts.ts";
import type { AssetFile } from "../provisioner/assets.ts";
import type { CloudflarePermissionScope } from "./token-template.ts";

export interface CloudflareApiCallRecord {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  accountId: string;
  action: string;
  timestamp: string;
  /** Whether the call could change the account (absent: anything but a GET); a read-only D1 query (a POST) is not a write. */
  write?: boolean;
}

/** Whether a recorded call could have changed the account. */
export const isMutatingApiCall = (call: CloudflareApiCallRecord): boolean => call.write ?? call.method !== "GET";

export interface CloudflareWorkerScriptState {
  scriptName: string;
  versionId: string;
  sha256: string;
  buildHash?: string;
  codeHash?: string;
  graphHash?: string;
  code: string;
  bindings: Array<Record<string, unknown>>;
  cronTriggers: string[];
  secrets: string[];
  updatedAt: string;
}

export interface CloudflareD1DatabaseState {
  uuid: string;
  name: string;
  appliedMigrations: Array<{
    name: string;
    sha256: string;
    appliedAt: string;
  }>;
  /** Keyed by graph id for app-wide graphs, by `<workspace>:<id>` for any other workspace. */
  graphs: Record<string, { graph: string; updatedAt: string; workspaceId?: string }>;
  schedules?: Array<Record<string, unknown>>;
  graphHash?: string;
  /** What the account records as last deployed (the real client reads these from the database's own state table). */
  buildHash?: string;
  codeHash?: string;
  /** When recordDeployState last wrote the build hash. */
  recordedAt?: string;
  tables: string[];
  /** Story 14.44: the CREATE statement the database keeps for each entity table. Missing when it is not known (the fake). */
  tableSql?: Record<string, string>;
}

export interface CloudflareQueueState {
  queueId: string;
  queueName: string;
  createdAt: string;
}

export interface CloudflareWorkflowState {
  name: string;
  className: string;
  scriptName: string;
  updatedAt: string;
}

export interface CloudflareTokenCheckResult {
  /** How the permissions were established: the token's own policies, or one harmless read per capability (Read only; Edit is confirmed by the first deploy). */
  verifiedBy?: "policies" | "read-probe";
  valid: boolean;
  tokenId: string | null;
  status: "active" | "disabled" | "expired" | "invalid";
  expiresOn: string | null;
  isGlobalApiKey: boolean;
  account: {
    id: string;
    name: string;
    subdomain: string | null;
  } | null;
  permissions: Record<CloudflarePermissionScope, { granted: boolean; message?: string; confirmed?: boolean }>;
  missingPermissions: CloudflarePermissionScope[];
}

export interface GetScriptOptions {
  /** Version ids Studio made itself (uploads, secret puts); a newer unannotated version not listed here makes the code unknown. */
  trustedVersionIds?: readonly string[];
}

export interface CloudflareApiClient {
  readonly calls: ReadonlyArray<CloudflareApiCallRecord>;
  /** How many Worker uploads this client made. */
  readonly scriptUploadCount?: number;
  verifyTokenAndPermissions(accountId: string, token: string): Promise<CloudflareTokenCheckResult>;
  getScript(accountId: string, token: string, scriptName: string, options?: GetScriptOptions): Promise<CloudflareWorkerScriptState | null>;
  /** The account's workers.dev subdomain, or null if it has none (the real client; the address of every Worker). */
  getWorkersSubdomain?(accountId: string, token: string): Promise<string | null>;
  /** Story 6.18: the account's subscriptions (needs Billing Read; a refusal throws CloudflareApiError), for plan suggestions only. */
  getAccountSubscriptions?(accountId: string, token: string): Promise<{ result: unknown; totalCount?: number }>;
  /** The Worker's version ids, newest first (the real client), or null if there is no such Worker. */
  listScriptVersionIds?(accountId: string, token: string, scriptName: string): Promise<string[] | null>;
  putScript(
    accountId: string,
    token: string,
    scriptName: string,
    input: {
      code: string;
      sha256: string;
      bindings?: Array<Record<string, unknown>>;
      cronTriggers?: string[];
      compatibilityDate?: string;
      compatibilityFlags?: string[];
      /** The environment's D1 database, bound as DB by a real upload. */
      databaseId?: string;
      /** Further bindings a real upload carries (PX_ENVIRONMENT, the GraphRunner Workflow). Never a secret: secrets go through putScriptSecret. */
      deployBindings?: Array<Record<string, unknown>>;
      /**
       * Story 4.8: secrets the Worker does not hold yet, carried by this upload (secret_text) so its first version already
       * has them; story 11.26: also a held secret whose value changed. Secrets not carried keep their values.
       */
      secrets?: Record<string, string>;
      /** Story 3.1: static assets to upload (direct upload) and attach to this upload. */
      assets?: AssetFile[];
      /** Story 3.1: the project's identity; assets are refused unless it is known and not "stub" (fail closed). */
      identity?: string;
    } & ComposedWorkerParts,
  ): Promise<{
    scriptName: string;
    versionId: string;
    sha256: string;
    url: string;
  }>;
  /** Records the deployed build, code and graph hashes where the next plan reads them (fake: memory; HTTP: the env's D1). */
  recordDeployState?(
    accountId: string,
    token: string,
    scriptName: string,
    databaseName: string,
    meta: { buildHash?: string; codeHash?: string; graphHash?: string },
  ): Promise<void>;
  deleteScript(accountId: string, token: string, scriptName: string): Promise<void>;
  putScriptSecret(
    accountId: string,
    token: string,
    scriptName: string,
    secretName: string,
    secretValue: string,
  ): Promise<{ name: string; type: "secret_text"; versionId?: string }>;
  deleteScriptSecret?(accountId: string, token: string, scriptName: string, secretName: string): Promise<void>;
  putCronTriggers(accountId: string, token: string, scriptName: string, crons: string[]): Promise<string[]>;
  listDatabases(accountId: string, token: string): Promise<Array<{ uuid: string; name: string }>>;
  getDatabase?(accountId: string, token: string, nameOrId: string): Promise<CloudflareD1DatabaseState | null>;
  ensureDatabase(accountId: string, token: string, name: string): Promise<CloudflareD1DatabaseState>;
  deleteDatabase(accountId: string, token: string, databaseId: string): Promise<void>;
  applyDatabaseMigration(accountId: string, token: string, databaseId: string, migration: { name: string; sql: string; sha256: string }): Promise<void>;
  /**
   * A D1 Time Travel bookmark for the database's current state (taken before a deploy applies pending migrations), or,
   * with `timestamp` (RFC 3339), for that past time: Cloudflare refuses a time past Time Travel's retention (story 6.4).
   */
  getD1Bookmark(accountId: string, token: string, databaseId: string, timestamp?: string): Promise<string>;
  /** Restores the database to a bookmark; the answer's previous_bookmark undoes the restore. */
  restoreD1(accountId: string, token: string, databaseId: string, bookmark: string): Promise<{ previous_bookmark: string }>;
  /** Stores a graph row for one workspace; the Studio deploy path writes app-wide graphs, under APP_WORKSPACE. */
  putStoredGraph(
    accountId: string,
    token: string,
    databaseId: string,
    workspaceId: string,
    graphId: string,
    graphJson: string,
  ): Promise<{ graphId: string; updatedAt: string }>;
  putScheduleRows?(
    accountId: string,
    token: string,
    databaseId: string,
    schedules: Array<Record<string, unknown>>,
  ): Promise<{ count: number; updatedAt: string }>;
  listQueues?(accountId: string, token: string): Promise<CloudflareQueueState[]>;
  ensureQueue(accountId: string, token: string, queueName: string): Promise<CloudflareQueueState>;
  deleteQueue(accountId: string, token: string, queueName: string): Promise<void>;
  listWorkflows?(accountId: string, token: string): Promise<CloudflareWorkflowState[]>;
  putWorkflow(accountId: string, token: string, workflowName: string, definition: { className: string; scriptName: string }): Promise<CloudflareWorkflowState>;
  deleteWorkflow(accountId: string, token: string, workflowName: string): Promise<void>;
}
