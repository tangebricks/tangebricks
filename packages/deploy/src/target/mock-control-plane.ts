import { AppliedMigrationSet, migrationKey } from "../migration-key.ts";
import { CloudflareApiError, CloudflareNetworkError } from "../provisioner/cloudflare.ts";
import { storedGraphKey } from "../sandbox-dispatcher.ts";
import { createSqlOf, runOnTables, tablesOf } from "../table-columns.ts";
import { APP_WORKSPACE, GRAPH_TABLE, LATENCY_TABLE } from "../worker/graph-run.ts";
import type {
  CloudflareApiCallRecord,
  CloudflareApiClient,
  CloudflareD1DatabaseState,
  CloudflareQueueState,
  CloudflareTokenCheckResult,
  CloudflareWorkerScriptState,
  CloudflareWorkflowState,
} from "./control-plane.ts";
import { REQUIRED_CLOUDFLARE_PERMISSIONS } from "./token-template.ts";
import type { CloudflareAccountSummary, CloudflarePermissionScope } from "./token-template.ts";

export interface RegisteredMockToken {
  token: string;
  tokenId: string;
  accountId: string;
  accountName: string;
  accounts?: CloudflareAccountSummary[];
  subdomain: string | null;
  status: "active" | "disabled" | "expired";
  expiresOn?: string | null;
  isGlobalApiKey?: boolean;
  permissions: readonly CloudflarePermissionScope[];
}

/** Migrations that are only named, never run here, may have made any table: from then on the SQL can't be checked. */
function forgetTablesUnlessKnown(db: CloudflareD1DatabaseState, names: ReadonlyArray<string | { name: string }>): void {
  const ran = new AppliedMigrationSet(db.appliedMigrations.map((m) => m.name));
  if (names.length !== db.appliedMigrations.length || names.some((m) => !ran.has(typeof m === "string" ? m : m.name))) delete db.tableSql;
}

export class MockCloudflareControlPlane implements CloudflareApiClient {
  private readonly tokens = new Map<string, RegisteredMockToken>();
  private readonly scripts = new Map<string, CloudflareWorkerScriptState>();
  private readonly databases = new Map<string, CloudflareD1DatabaseState>();
  private readonly queues = new Map<string, CloudflareQueueState>();
  private readonly workflows = new Map<string, CloudflareWorkflowState>();
  private readonly callLog: CloudflareApiCallRecord[] = [];
  private versionCounter = 1;
  private dbCounter = 1;
  private queueCounter = 1;
  private bookmarkCounter = 1;
  private readonly bookmarks = new Map<string, { key: string; state: CloudflareD1DatabaseState }>();

  get calls(): ReadonlyArray<CloudflareApiCallRecord> {
    return this.callLog;
  }

  get mutatingCalls(): ReadonlyArray<CloudflareApiCallRecord> {
    return this.callLog.filter((c) => c.method !== "GET");
  }

  get scriptUploadCount(): number {
    return this.callLog.filter((c) => c.action === "put_script").length;
  }

  clearCalls(): void {
    this.callLog.length = 0;
  }

  inspectDatabase(accountId: string, nameOrId: string): CloudflareD1DatabaseState | null {
    for (const [k, db] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (db.name === nameOrId || db.name === `${nameOrId}-db` || db.uuid === nameOrId)) {
        return structuredClone(db);
      }
    }
    return null;
  }

  inspectScript(accountId: string, scriptName: string): CloudflareWorkerScriptState | null {
    const found = this.scripts.get(`${accountId}:${scriptName}`);
    return found ? structuredClone(found) : null;
  }

  registerToken(spec: Partial<RegisteredMockToken> & { token: string; accountId: string }): void {
    this.tokens.set(spec.token, {
      token: spec.token,
      tokenId: spec.tokenId ?? "cf_tok_mock_default",
      accountId: spec.accountId,
      accountName: spec.accountName ?? "Mock Cloudflare Account",
      accounts: spec.accounts,
      subdomain: spec.subdomain !== undefined ? spec.subdomain : "mock-workers",
      status: spec.status ?? "active",
      expiresOn: spec.expiresOn ?? null,
      isGlobalApiKey: spec.isGlobalApiKey ?? false,
      permissions: spec.permissions ? [...spec.permissions] : [...REQUIRED_CLOUDFLARE_PERMISSIONS],
    });
  }

  getRegisteredToken(token: string): RegisteredMockToken | undefined {
    return this.tokens.get(token);
  }

  hasRegisteredTokens(): boolean {
    return this.tokens.size > 0;
  }

  revokeAtCloudflare(token: string): void {
    const existing = this.tokens.get(token);
    if (existing) {
      this.tokens.set(token, { ...existing, status: "disabled" });
    }
  }

  mutateScriptOutOfBand(accountId: string, scriptName: string, patch: Partial<CloudflareWorkerScriptState>): void {
    const key = `${accountId}:${scriptName}`;
    const current = this.scripts.get(key);
    if (current) {
      this.scripts.set(key, {
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  private recordCall(method: CloudflareApiCallRecord["method"], path: string, accountId: string, action: string): void {
    this.callLog.push({
      method,
      path,
      accountId,
      action,
      timestamp: new Date().toISOString(),
    });
  }

  private assertAuthorized(
    accountId: string,
    token: string,
    requiredScope: CloudflarePermissionScope,
    method: CloudflareApiCallRecord["method"],
    path: string,
    action: string,
  ): RegisteredMockToken {
    this.recordCall(method, path, accountId, action);
    const entry = this.tokens.get(token);
    if (!entry || entry.status !== "active") {
      throw new Error(`Cloudflare API 401 Unauthorized: invalid or inactive API token for ${method} ${path}`);
    }
    if (entry.accountId !== accountId) {
      throw new Error(`Cloudflare API 403 Forbidden: token does not grant access to account ${accountId}`);
    }
    if (!entry.permissions.includes(requiredScope)) {
      throw new Error(`Cloudflare API 403 Forbidden: missing required permission "${requiredScope}"`);
    }
    return entry;
  }

  async verifyTokenAndPermissions(accountId: string, token: string): Promise<CloudflareTokenCheckResult> {
    this.recordCall("GET", `/accounts/${accountId}/tokens/verify`, accountId, "verify_token");
    const entry = this.tokens.get(token);
    if (!entry) {
      const permissions = Object.fromEntries(
        REQUIRED_CLOUDFLARE_PERMISSIONS.map((scope) => [
          scope,
          {
            granted: false,
            message: "Token could not be authenticated by Cloudflare.",
          },
        ]),
      ) as CloudflareTokenCheckResult["permissions"];
      return {
        valid: false,
        tokenId: null,
        status: "invalid",
        expiresOn: null,
        isGlobalApiKey: false,
        account: null,
        permissions,
        missingPermissions: [...REQUIRED_CLOUDFLARE_PERMISSIONS],
      };
    }

    const wrongAccount = entry.accountId !== accountId;
    const isActive = entry.status === "active" && !wrongAccount;
    const missingPermissions: CloudflarePermissionScope[] = [];
    const permissions = {} as CloudflareTokenCheckResult["permissions"];

    for (const scope of REQUIRED_CLOUDFLARE_PERMISSIONS) {
      const granted = isActive && !entry.isGlobalApiKey && entry.permissions.includes(scope);
      if (!granted) {
        missingPermissions.push(scope);
      }
      permissions[scope] = {
        granted,
        ...(granted
          ? {}
          : {
              message: wrongAccount
                ? `Token is scoped to account ${entry.accountId}, not ${accountId}.`
                : entry.isGlobalApiKey
                  ? "Over-broad Global API Key rejected; create a scoped API token instead."
                  : `Missing "${scope}" permission on this token.`,
            }),
      };
    }

    return {
      valid: isActive && !entry.isGlobalApiKey && missingPermissions.length === 0,
      tokenId: entry.tokenId,
      status: wrongAccount ? "invalid" : entry.status,
      expiresOn: entry.expiresOn ?? null,
      isGlobalApiKey: Boolean(entry.isGlobalApiKey),
      account: wrongAccount
        ? null
        : {
            id: entry.accountId,
            name: entry.accountName,
            subdomain: entry.subdomain,
          },
      permissions,
      missingPermissions,
    };
  }

  /**
   * Story 6.18 (test-only): what GET /accounts/{id}/subscriptions answers. The default is a refusal (403), as for a deploy
   * token without Billing Read; "unreachable" plays a network failure.
   */
  subscriptionsAnswer: { status: number; result?: unknown; totalCount?: number } | "unreachable" = { status: 403 };

  async getAccountSubscriptions(accountId: string, _token: string): Promise<{ result: unknown; totalCount?: number }> {
    this.recordCall("GET", `/accounts/${accountId}/subscriptions`, accountId, "get_subscriptions");
    const answer = this.subscriptionsAnswer;
    if (answer === "unreachable") throw new CloudflareNetworkError("GET", "/accounts/{account}/subscriptions", "network down");
    if (answer.status >= 400) {
      throw new CloudflareApiError("GET", "/accounts/{account}/subscriptions", answer.status, [9109], ["Unauthorized to access requested resource"], "");
    }
    return { result: answer.result, ...(answer.totalCount !== undefined ? { totalCount: answer.totalCount } : {}) };
  }

  async getScript(accountId: string, token: string, scriptName: string): Promise<CloudflareWorkerScriptState | null> {
    this.assertAuthorized(accountId, token, "Workers Scripts: Edit", "GET", `/accounts/${accountId}/workers/scripts/${scriptName}`, "get_script");
    const found = this.scripts.get(`${accountId}:${scriptName}`);
    return found ? structuredClone(found) : null;
  }

  async putScript(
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
      secrets?: Record<string, string>;
    },
  ): Promise<{
    scriptName: string;
    versionId: string;
    sha256: string;
    url: string;
  }> {
    const entry = this.assertAuthorized(accountId, token, "Workers Scripts: Edit", "PUT", `/accounts/${accountId}/workers/scripts/${scriptName}`, "put_script");
    const key = `${accountId}:${scriptName}`;
    const existing = this.scripts.get(key);
    const versionId = `ver_${this.versionCounter++}_${input.sha256.slice(0, 8)}`;
    const nextState: CloudflareWorkerScriptState = {
      scriptName,
      versionId,
      sha256: input.sha256,
      code: input.code,
      bindings: input.bindings ?? existing?.bindings ?? [],
      cronTriggers: input.cronTriggers ?? existing?.cronTriggers ?? [],
      secrets: [...new Set([...(existing?.secrets ?? []), ...Object.keys(input.secrets ?? {})])],
      updatedAt: new Date().toISOString(),
    };
    this.scripts.set(key, nextState);
    const sub = entry.subdomain ?? "workers";
    return {
      scriptName,
      versionId,
      sha256: input.sha256,
      url: `https://${scriptName}.${sub}.workers.dev`,
    };
  }

  async deleteScript(accountId: string, token: string, scriptName: string): Promise<void> {
    this.assertAuthorized(accountId, token, "Workers Scripts: Edit", "DELETE", `/accounts/${accountId}/workers/scripts/${scriptName}`, "delete_script");
    this.scripts.delete(`${accountId}:${scriptName}`);
  }

  async putScriptSecret(
    accountId: string,
    token: string,
    scriptName: string,
    secretName: string,
    _secretValue: string,
  ): Promise<{ name: string; type: "secret_text" }> {
    this.assertAuthorized(
      accountId,
      token,
      "Workers Scripts: Edit",
      "PUT",
      `/accounts/${accountId}/workers/scripts/${scriptName}/secrets`,
      "put_script_secret",
    );
    const key = `${accountId}:${scriptName}`;
    const existing = this.scripts.get(key);
    if (existing && !existing.secrets.includes(secretName)) {
      existing.secrets.push(secretName);
    }
    return { name: secretName, type: "secret_text" };
  }

  async putCronTriggers(accountId: string, token: string, scriptName: string, crons: string[]): Promise<string[]> {
    this.assertAuthorized(
      accountId,
      token,
      "Workers Scripts: Edit",
      "PUT",
      `/accounts/${accountId}/workers/scripts/${scriptName}/schedules`,
      "put_cron_triggers",
    );
    const key = `${accountId}:${scriptName}`;
    const existing = this.scripts.get(key);
    if (existing) {
      existing.cronTriggers = [...crons];
      existing.updatedAt = new Date().toISOString();
    }
    return [...crons];
  }

  async listDatabases(accountId: string, token: string): Promise<Array<{ uuid: string; name: string }>> {
    this.assertAuthorized(accountId, token, "D1: Edit", "GET", `/accounts/${accountId}/d1/database`, "list_databases");
    const out: Array<{ uuid: string; name: string }> = [];
    for (const [k, db] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`)) {
        out.push({ uuid: db.uuid, name: db.name });
      }
    }
    return out;
  }

  async getDatabase(accountId: string, token: string, nameOrId: string): Promise<CloudflareD1DatabaseState | null> {
    this.assertAuthorized(accountId, token, "D1: Edit", "GET", `/accounts/${accountId}/d1/database/${nameOrId}`, "get_database");
    for (const [k, db] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (db.name === nameOrId || db.uuid === nameOrId)) {
        return structuredClone(db);
      }
    }
    return null;
  }

  async ensureDatabase(accountId: string, token: string, name: string): Promise<CloudflareD1DatabaseState> {
    this.assertAuthorized(accountId, token, "D1: Edit", "POST", `/accounts/${accountId}/d1/database`, "ensure_database");
    const key = `${accountId}:${name}`;
    let existing = this.databases.get(key);
    if (!existing) {
      existing = {
        uuid: `d1_${this.dbCounter++}_${name}`,
        name,
        appliedMigrations: [],
        graphs: {},
        schedules: [],
        tables: [GRAPH_TABLE, LATENCY_TABLE],
        tableSql: {},
      };
      this.databases.set(key, existing);
    }
    return structuredClone(existing);
  }

  async deleteDatabase(accountId: string, token: string, databaseId: string): Promise<void> {
    this.assertAuthorized(accountId, token, "D1: Edit", "DELETE", `/accounts/${accountId}/d1/database/${databaseId}`, "delete_database");
    for (const [k, v] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (v.uuid === databaseId || v.name === databaseId)) {
        this.databases.delete(k);
      }
    }
  }

  async applyDatabaseMigration(accountId: string, token: string, databaseId: string, migration: { name: string; sql: string; sha256: string }): Promise<void> {
    this.assertAuthorized(accountId, token, "D1: Edit", "POST", `/accounts/${accountId}/d1/database/${databaseId}/query`, "apply_database_migration");
    for (const [k, v] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (v.uuid === databaseId || v.name === databaseId)) {
        // As D1 would: running a migration that already ran under another counter (renumbered because a brick added one
        // before it) fails (an ALTER TABLE ... ADD COLUMN a second time is "duplicate column"). The same name again is a no-op.
        const sameKey = v.appliedMigrations.find((m) => migrationKey(m.name) === migrationKey(migration.name));
        if (sameKey && sameKey.name !== migration.name) {
          throw new Error(`D1_ERROR: migration ${migration.name} already ran as ${sameKey.name} (re-running it would fail half-way)`);
        }
        if (!sameKey) {
          // As D1 would: a table or column that isn't there, or is there already, stops the migration, and it isn't recorded.
          if (v.tableSql) {
            const tables = tablesOf(v.tableSql);
            const error = runOnTables(tables, migration.sql);
            if (error) throw new Error(`D1_ERROR: ${error} (migration ${migration.name})`);
            // An entity's table made without a list of columns: from here on the fake can't tell what is there.
            if ([...tables].some(([table, columns]) => columns.size === 0 && table.startsWith("ent_"))) delete v.tableSql;
            else v.tableSql = createSqlOf(tables);
          }
          v.appliedMigrations.push({
            name: migration.name,
            sha256: migration.sha256,
            appliedAt: new Date().toISOString(),
          });
        }
      }
    }
  }

  async getD1Bookmark(accountId: string, token: string, databaseId: string, timestamp?: string): Promise<string> {
    this.assertAuthorized(accountId, token, "D1: Edit", "GET", `/accounts/${accountId}/d1/database/${databaseId}/time_travel/bookmark`, "get_d1_bookmark");
    const key = this.databaseKey(accountId, databaseId);
    if (!key) throw new Error(`D1 database ${databaseId} not found`);
    // a past time is only looked up (the fake keeps every bookmark it made)
    if (timestamp !== undefined) return `bm_mock_at_${timestamp}`;
    const bookmark = `bm_mock_${this.bookmarkCounter++}`;
    this.bookmarks.set(bookmark, { key, state: structuredClone(this.databases.get(key)!) });
    return bookmark;
  }

  async restoreD1(accountId: string, token: string, databaseId: string, bookmark: string): Promise<{ previous_bookmark: string }> {
    this.assertAuthorized(accountId, token, "D1: Edit", "POST", `/accounts/${accountId}/d1/database/${databaseId}/time_travel/restore`, "restore_d1");
    const key = this.databaseKey(accountId, databaseId);
    if (!key) throw new Error(`D1 database ${databaseId} not found`);
    const snap = this.bookmarks.get(bookmark);
    if (!snap || snap.key !== key) throw new Error(`bookmark ${bookmark} not found for D1 database ${databaseId}`);
    const previous = `bm_mock_${this.bookmarkCounter++}`;
    this.bookmarks.set(previous, { key, state: structuredClone(this.databases.get(key)!) });
    this.databases.set(key, structuredClone(snap.state));
    return { previous_bookmark: previous };
  }

  private databaseKey(accountId: string, databaseId: string): string | null {
    for (const [k, v] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (v.uuid === databaseId || v.name === databaseId)) return k;
    }
    return null;
  }

  async putStoredGraph(
    accountId: string,
    token: string,
    databaseId: string,
    workspaceId: string,
    graphId: string,
    graphJson: string,
  ): Promise<{ graphId: string; updatedAt: string }> {
    this.assertAuthorized(accountId, token, "D1: Edit", "POST", `/accounts/${accountId}/d1/database/${databaseId}/query`, "put_stored_graph");
    const updatedAt = new Date().toISOString();
    for (const [k, v] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (v.uuid === databaseId || v.name === databaseId)) {
        v.graphs[storedGraphKey(workspaceId, graphId)] = { graph: graphJson, updatedAt, workspaceId };
      }
    }
    return { graphId, updatedAt };
  }

  async putScheduleRows(
    accountId: string,
    token: string,
    databaseId: string,
    schedules: Array<Record<string, unknown>>,
  ): Promise<{ count: number; updatedAt: string }> {
    this.assertAuthorized(accountId, token, "D1: Edit", "POST", `/accounts/${accountId}/d1/database/${databaseId}/query`, "put_schedule_rows");
    const updatedAt = new Date().toISOString();
    for (const [k, v] of this.databases.entries()) {
      if (k.startsWith(`${accountId}:`) && (v.uuid === databaseId || v.name === databaseId)) {
        v.schedules = schedules.map((s) => structuredClone(s));
      }
    }
    return { count: schedules.length, updatedAt };
  }

  async listQueues(accountId: string, token: string): Promise<CloudflareQueueState[]> {
    this.assertAuthorized(accountId, token, "Queues: Edit", "GET", `/accounts/${accountId}/queues`, "list_queues");
    const out: CloudflareQueueState[] = [];
    for (const [k, q] of this.queues.entries()) {
      if (k.startsWith(`${accountId}:`)) {
        out.push(structuredClone(q));
      }
    }
    return out;
  }

  async ensureQueue(accountId: string, token: string, queueName: string): Promise<CloudflareQueueState> {
    this.assertAuthorized(accountId, token, "Queues: Edit", "POST", `/accounts/${accountId}/queues`, "ensure_queue");
    const key = `${accountId}:${queueName}`;
    let existing = this.queues.get(key);
    if (!existing) {
      existing = {
        queueId: `q_${this.queueCounter++}_${queueName}`,
        queueName,
        createdAt: new Date().toISOString(),
      };
      this.queues.set(key, existing);
    }
    return structuredClone(existing);
  }

  async deleteQueue(accountId: string, token: string, queueName: string): Promise<void> {
    this.assertAuthorized(accountId, token, "Queues: Edit", "DELETE", `/accounts/${accountId}/queues/${queueName}`, "delete_queue");
    this.queues.delete(`${accountId}:${queueName}`);
  }

  async listWorkflows(accountId: string, token: string): Promise<CloudflareWorkflowState[]> {
    this.assertAuthorized(accountId, token, "Workers Scripts: Edit", "GET", `/accounts/${accountId}/workflows`, "list_workflows");
    const out: CloudflareWorkflowState[] = [];
    for (const [k, wf] of this.workflows.entries()) {
      if (k.startsWith(`${accountId}:`)) {
        out.push(structuredClone(wf));
      }
    }
    return out;
  }

  async putWorkflow(
    accountId: string,
    token: string,
    workflowName: string,
    definition: { className: string; scriptName: string },
  ): Promise<CloudflareWorkflowState> {
    this.assertAuthorized(accountId, token, "Workers Scripts: Edit", "PUT", `/accounts/${accountId}/workflows/${workflowName}`, "put_workflow");
    const key = `${accountId}:${workflowName}`;
    const state: CloudflareWorkflowState = {
      name: workflowName,
      className: definition.className,
      scriptName: definition.scriptName,
      updatedAt: new Date().toISOString(),
    };
    this.workflows.set(key, state);
    return structuredClone(state);
  }

  async deleteWorkflow(accountId: string, token: string, workflowName: string): Promise<void> {
    this.assertAuthorized(accountId, token, "Workers Scripts: Edit", "DELETE", `/accounts/${accountId}/workflows/${workflowName}`, "delete_workflow");
    this.workflows.delete(`${accountId}:${workflowName}`);
  }

  async recordDeployState(
    accountId: string,
    _token: string,
    scriptName: string,
    databaseName: string,
    meta: { buildHash?: string; codeHash?: string; graphHash?: string },
  ): Promise<void> {
    this.recordEnvironmentMetadata(accountId, scriptName, databaseName, meta);
    const db = this.databases.get(`${accountId}:${databaseName}`);
    if (db && meta.buildHash !== undefined) db.recordedAt = new Date().toISOString();
  }

  recordEnvironmentMetadata(
    accountId: string,
    scriptName: string,
    databaseName: string,
    meta: {
      buildHash?: string;
      codeHash?: string;
      graphHash?: string;
      graphs?: Record<string, string>;
      schedules?: string[];
      appliedMigrations?: Array<
        | string
        | {
            name: string;
            sha256: string;
            appliedAt: string;
          }
      >;
    },
  ): void {
    const scriptKey = `${accountId}:${scriptName}`;
    const existingScript = this.scripts.get(scriptKey);
    if (existingScript) {
      if (meta.buildHash !== undefined) existingScript.buildHash = meta.buildHash;
      if (meta.codeHash !== undefined) existingScript.codeHash = meta.codeHash;
      if (meta.graphHash !== undefined) existingScript.graphHash = meta.graphHash;
    }
    const dbKey = `${accountId}:${databaseName}`;
    const existingDb = this.databases.get(dbKey);
    if (existingDb) {
      if (meta.graphHash !== undefined) {
        existingDb.graphHash = meta.graphHash;
      }
      if (meta.graphs !== undefined) {
        const now = new Date().toISOString();
        // meta.graphs are the app-wide graphs; a workspace's own rows are kept as they are
        const nextGraphs: Record<string, { graph: string; updatedAt: string; workspaceId?: string }> = Object.fromEntries(
          Object.entries(existingDb.graphs).filter(([, g]) => g.workspaceId !== undefined && g.workspaceId !== APP_WORKSPACE),
        );
        for (const [gid, gval] of Object.entries(meta.graphs)) {
          nextGraphs[gid] = { graph: gval, updatedAt: now, workspaceId: APP_WORKSPACE };
        }
        existingDb.graphs = nextGraphs;
      }
      if (meta.schedules !== undefined) {
        existingDb.schedules = meta.schedules.map((s) => ({ cron: s }));
      }
      if (meta.appliedMigrations !== undefined) {
        const now = new Date().toISOString();
        forgetTablesUnlessKnown(existingDb, meta.appliedMigrations);
        const ran = new Map(existingDb.appliedMigrations.map((m) => [m.name, m]));
        existingDb.appliedMigrations = meta.appliedMigrations.map((m) =>
          typeof m === "string" ? (ran.get(m) ?? { name: m, sha256: `sha256_${m}`, appliedAt: now }) : structuredClone(m),
        );
      }
    }
  }

  async getWorkerScript(accountId: string, _token: string, scriptName: string): Promise<CloudflareWorkerScriptState | null> {
    const found = this.scripts.get(`${accountId}:${scriptName}`);
    return found ? structuredClone(found) : null;
  }

  async getCronTriggers(accountId: string, _token: string, scriptName: string): Promise<string[]> {
    const found = this.scripts.get(`${accountId}:${scriptName}`);
    return found ? [...found.cronTriggers] : [];
  }

  mutateWorkerOutOfBand(accountId: string, scriptName: string, patch: { sha256?: string; deleteScript?: boolean }): void {
    const key = `${accountId}:${scriptName}`;
    if (patch.deleteScript) {
      this.scripts.delete(key);
      return;
    }
    const current = this.scripts.get(key);
    if (current && patch.sha256) {
      this.scripts.set(key, {
        ...current,
        sha256: patch.sha256,
        codeHash: patch.sha256,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  mutateDatabaseOutOfBand(
    accountId: string,
    databaseName: string,
    patch: {
      appliedMigrations?: Array<
        | string
        | {
            name: string;
            sha256: string;
            appliedAt: string;
          }
      >;
      graphs?: Record<string, { graph: string; updatedAt: string }>;
      schedules?: Array<Record<string, unknown>>;
    },
  ): void {
    const dbKey = `${accountId}:${databaseName}`;
    const current = this.databases.get(dbKey);
    if (current) {
      if (patch.appliedMigrations !== undefined) forgetTablesUnlessKnown(current, patch.appliedMigrations);
      const now = new Date().toISOString();
      this.databases.set(dbKey, {
        ...current,
        ...(patch.graphs !== undefined ? { graphs: patch.graphs } : {}),
        ...(patch.schedules !== undefined ? { schedules: patch.schedules } : {}),
        ...(patch.appliedMigrations !== undefined
          ? {
              appliedMigrations: patch.appliedMigrations.map((m) =>
                typeof m === "string" ? { name: m, sha256: `sha256_${m}`, appliedAt: now } : structuredClone(m),
              ),
            }
          : {}),
      });
    }
  }

  inspectWorker(accountId: string, scriptName: string): CloudflareWorkerScriptState | null {
    const found = this.scripts.get(`${accountId}:${scriptName}`);
    return found ? structuredClone(found) : null;
  }

  deleteQueueOutOfBand(accountId: string, queueName: string): void {
    this.queues.delete(`${accountId}:${queueName}`);
  }

  mutateCronTriggersOutOfBand(accountId: string, scriptName: string, cronTriggers: string[]): void {
    const key = `${accountId}:${scriptName}`;
    const current = this.scripts.get(key);
    if (current) {
      this.scripts.set(key, {
        ...current,
        cronTriggers: [...cronTriggers],
        updatedAt: new Date().toISOString(),
      });
    }
  }

  findActiveTokenForAccount(accountId: string): string | null {
    for (const [token, entry] of this.tokens.entries()) {
      if (entry.accountId === accountId && entry.status === "active") {
        return token;
      }
    }
    return null;
  }
}
