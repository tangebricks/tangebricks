import type { ConnectionLookupSelector, ConnectionUse, D1Like, D1Statement } from "@tangebricks/sdk";
import { collectSecretStringsFromValue, insertStructuredLog } from "@tangebricks/telemetry";
import { requireSavedFor } from "./saved-address.ts";

const OAUTH_REFRESH_BUFFER_MS = 60_000;
const REFRESH_LOCK_DURATION_MS = 15_000;

export const PX_CONNECTIONS_MIGRATION_SQL = `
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_px_connections_project_ref ON px_connections(project_id, ref);
CREATE INDEX IF NOT EXISTS idx_px_connections_app ON px_connections(project_id, env_name, app);
CREATE INDEX IF NOT EXISTS idx_px_connections_ws ON px_connections(workspace_id, app);
`;

export type CaseAConnectionStatus = "connected" | "expired" | "revoked" | "error";

export type CaseAAuthType =
  | "oauth2"
  | "apiKey"
  | "api_key"
  | "api-key"
  | "basic"
  | "bearer"
  | "webhook_secret"
  | "webhook-secret"
  | "webhookSecret"
  | "hmac_webhook_only"
  | "none"
  | (string & {});

export interface SealedConnectionCredentials {
  app?: string;
  authType?: CaseAAuthType;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: number | string | null;
  apiKey?: string;
  secret?: string;
  webhookSecret?: string;
  signingSecret?: string;
  token?: string;
  username?: string;
  password?: string;
  headerName?: string;
  prefix?: string;
  in?: "header" | "query";
  queryParam?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  workspaceId?: string;
  [key: string]: unknown;
}

export interface PxConnectionRow {
  ref: string;
  project_id: string;
  env_name: string;
  workspace_id: string;
  app: string;
  auth_type: string;
  label: string;
  scopes_json: string;
  ciphertext_b64: string;
  iv_b64: string;
  key_hint: string;
  status: CaseAConnectionStatus;
  expires_at: number | null;
  refresh_lock_until: number | null;
  last_checked_at: string | null;
  updated_at: string;
  /** Where its key may be sent (saved-address.ts); null in a row saved before that was kept. */
  saved_for?: string | null;
}

export interface UpsertSealedConnectionInput {
  ref: string;
  projectId?: string;
  envName?: string;
  workspaceId?: string;
  app: string;
  authType?: CaseAAuthType;
  label?: string;
  scopes?: string[];
  status?: CaseAConnectionStatus;
  expiresAt?: number | string | null;
  lastCheckedAt?: string | null;
  /** The address the key is saved for (saved-address.ts). */
  savedFor?: string | null;
  credentials: SealedConnectionCredentials;
}

export interface ConnectionMetadataRecord {
  ref: string;
  projectId: string;
  envName: string;
  workspaceId: string;
  app: string;
  authType: CaseAAuthType;
  label: string;
  scopes: string[];
  keyHint: string;
  status: CaseAConnectionStatus;
  expiresAt: number | null;
  lastCheckedAt: string | null;
  updatedAt: string;
}

/** An OAuth client as a refresh uses it. The address comes with it: its secret is sent to no other. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
}
/** The host's client for an app, if it still is the one of this id. */
export type OAuthClientLookup = (app: string, clientId: string) => Promise<OAuthClient | null>;

export interface ResolveCaseAConnectionOptions {
  db?: D1Like;
  /**
   * Where a connection made with a client the host keeps (`oauthClientId` in its credentials) gets it from. The connection
   * holds the id only, and a step never sees the secret.
   */
  oauthClients?: OAuthClientLookup;
  /** Studio only (story 1.4): the project stamp for the connection.expired log line. */
  telemetryWrite?: { projectId?: string | null };
  connKey?: string;
  /** The run's project, when the runtime knows it: a connection row of another project is never used (story 1.17). */
  projectId?: string;
  envName?: string;
  /** Set by a host that keeps one table for several environments (Studio): a run outside production is refused a connection saved for production. */
  separateProduction?: boolean;
  /** The API the key is for (story 14.48). */
  use?: ConnectionUse;
  /** Set by a host that keeps every key's address (Studio): a key without one is not used. */
  savedAddresses?: boolean;
  workspaceId?: string;
  defaultApp?: string;
  tokenUrlByApp?: Readonly<Record<string, string>>;
  oauthFetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  trackedSecrets?: Set<string>;
  runId?: string | null;
  workflowId?: string | null;
  revision?: number | null;
  nodeId?: string | null;
  onConnectionExpired?: (event: {
    type: "connection.expired";
    ref: string;
    app: string;
    workspaceId: string;
    reason: string;
    timestamp: string;
  }) => void | Promise<void>;
}

/**
 * Why a run was not given a secret, when the host says so: `PX_SECRETS_LEFT_OUT` is a JSON object of secret name to the
 * environment it is saved for. Empty when it does not.
 */
export function leftOutNote(env: Readonly<Record<string, unknown>> | undefined, name: string): string {
  if (typeof env?.PX_SECRETS_LEFT_OUT !== "string") return "";
  const savedFor = (JSON.parse(env.PX_SECRETS_LEFT_OUT) as Record<string, string>)[name];
  return savedFor ? `: it is saved for ${savedFor} only` : "";
}

/**
 * A connection the host handed to the run (`connections`), by the step's name or reference; undefined when it handed in none
 * of that name. As with stored ones, a named connection is never replaced by the app's.
 */
export function handedInConnection(
  connections: Readonly<Record<string, Record<string, unknown>>> | undefined,
  nameOrSelector: string | ConnectionLookupSelector,
  /** The run's own workspace: a selector's workspaceId is never used. */
  workspaceId: string | undefined,
): Record<string, unknown> | undefined {
  if (!connections) return undefined;
  let keys: string[];
  const bothForms = (name: string) => [name, name.startsWith("project:") ? name.slice("project:".length) : `project:${name}`];
  /** A workspace's connection asked for by a name must be the one of that name. */
  let wanted = "";
  if (typeof nameOrSelector === "string") keys = bothForms(nameOrSelector);
  else {
    const { scope, ref, app } = nameOrSelector;
    const named = ref && ref !== app;
    if (scope === "workspace") {
      keys = app ? [`workspace:${workspaceId}:${app}`, `workspace:${app}`] : [];
      if (named) wanted = ref;
    } else if (named) keys = bothForms(ref);
    else keys = app ? [app] : [];
  }
  for (const key of keys) {
    const candidate = Object.hasOwn(connections, key) ? connections[key] : undefined;
    if (typeof candidate !== "object" || candidate === null) continue;
    if (!wanted || [candidate.ref, candidate.id, candidate.label].includes(wanted)) return candidate;
  }
  return undefined;
}

/** What a platform binding (a database, a bucket, a queue, a service) can do and a connection can't. */
const BINDING_METHODS = ["prepare", "fetch", "get", "put", "send", "run", "create", "idFromName"];

/** An app's own binding that holds a connection as an object, by its exact name. */
export function envConnection(
  env: Readonly<Record<string, unknown>> | undefined,
  nameOrSelector: string | ConnectionLookupSelector,
): Record<string, unknown> | undefined {
  const name = typeof nameOrSelector === "string" ? nameOrSelector : nameOrSelector.scope === "workspace" ? undefined : nameOrSelector.ref;
  if (!env || !name || !Object.hasOwn(env, name)) return undefined;
  const candidate = env[name];
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const connection = candidate as Record<string, unknown>;
  return BINDING_METHODS.some((method) => typeof connection[method] === "function") ? undefined : connection;
}

/** Some providers answer an error with HTTP 200. */
const refreshFailed = (response: Response, body: Record<string, unknown>) => !response.ok || (typeof body.error === "string" && body.error !== "");

const activeRefreshPromises = new Map<string, Promise<Record<string, unknown>>>();

export function resetConnectionRefreshLocksForTest(): void {
  activeRefreshPromises.clear();
}

function parseExpiresAtMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** `••••` plus the last 4 characters, only for a value of at least 12 characters (a shorter one shows `••••` alone). */
export function computeConnectionKeyHint(plaintext: string): string {
  const trimmed = plaintext.trim();
  return trimmed.length >= 12 ? `••••${trimmed.slice(-4)}` : "••••";
}

export async function deriveConnectionVaultKey(rawKeyMaterial?: string) {
  if (!rawKeyMaterial || rawKeyMaterial.trim().length === 0) {
    // No fallback key: connection credentials must never be sealed with a value written in source.
    throw new Error("Missing required secret PX_CONN_KEY");
  }
  const material = rawKeyMaterial.trim();
  // Old internal name, kept: renaming would break deployed apps.
  const encoded = new TextEncoder().encode(`projectx-studio-vault-v1:${material}`);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealConnectionCredentials(
  credentials: SealedConnectionCredentials,
  rawKeyMaterial?: string,
): Promise<{
  ciphertextB64: string;
  ivB64: string;
  keyHint: string;
}> {
  const key = await deriveConnectionVaultKey(rawKeyMaterial);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const serialized = JSON.stringify(credentials);
  const encoded = new TextEncoder().encode(serialized);
  const encryptedBuffer = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const primarySecret = String(
    credentials.accessToken ??
      credentials.apiKey ??
      credentials.secret ??
      credentials.webhookSecret ??
      credentials.signingSecret ??
      credentials.token ??
      credentials.password ??
      "",
  );
  return {
    ciphertextB64: toBase64(new Uint8Array(encryptedBuffer)),
    ivB64: toBase64(iv),
    keyHint: computeConnectionKeyHint(primarySecret),
  };
}

export async function unsealConnectionCredentials(ciphertextB64: string, ivB64: string, rawKeyMaterial?: string): Promise<SealedConnectionCredentials> {
  const key = await deriveConnectionVaultKey(rawKeyMaterial);
  const iv = fromBase64(ivB64);
  const ciphertext = fromBase64(ciphertextB64);
  const decryptedBuffer = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  const text = new TextDecoder().decode(decryptedBuffer);
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as SealedConnectionCredentials;
    }
    return { secret: String(parsed), apiKey: String(parsed), token: String(parsed) };
  } catch {
    // Support legacy single-string secret rows
    return { secret: text, apiKey: text, token: text, accessToken: text };
  }
}

export async function ensureConnectionsTable(db: D1Like): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS px_connections (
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
      )`,
    )
    .run();
  // Connection refs are per project. A table created before the composite key still has `ref` as its primary key; this
  // index lets the upsert below name (project_id, ref) as its conflict target there too.
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_px_connections_project_ref ON px_connections(project_id, ref)").run();
  await addSavedForColumn(db);
}

const withSavedFor = new WeakSet<object>();

/** Story 14.48: a table made before a key's address was kept gets the column, empty. */
async function addSavedForColumn(db: D1Like): Promise<void> {
  if (withSavedFor.has(db as object)) return;
  const columns = await db.prepare("PRAGMA table_info(px_connections)").all<{ name: string }>();
  if (!(columns.results ?? []).some((column) => column.name === "saved_for")) {
    try {
      await db.prepare("ALTER TABLE px_connections ADD COLUMN saved_for TEXT").run();
    } catch (error) {
      // Another isolate added it first.
      if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }
  withSavedFor.add(db as object);
}

export const ensurePxConnectionsTable = ensureConnectionsTable;

export async function upsertSealedConnection(db: D1Like, input: UpsertSealedConnectionInput, connKey?: string): Promise<ConnectionMetadataRecord> {
  await ensureConnectionsTable(db);
  const { statement, record } = await prepareSealedConnection(db, input, connKey);
  await statement.run();
  return record;
}

/**
 * The write of upsertSealedConnection as a statement for the caller's own `db.batch`. `onlyWhere` is a condition the row is
 * written under (`EXISTS (...)`), and `ivB64` identifies this write to the batch's later statements. The table must exist.
 */
export async function prepareSealedConnection(
  db: D1Like,
  input: UpsertSealedConnectionInput,
  connKey?: string,
  onlyWhere: { sql: string; values: unknown[] } = { sql: "1 = 1", values: [] },
): Promise<{ statement: D1Statement; record: ConnectionMetadataRecord; ivB64: string }> {
  const nowIso = new Date().toISOString();
  const projectId = input.projectId ?? "default";
  const envName = input.envName ?? "preview";
  const workspaceId = input.workspaceId ?? input.credentials.workspaceId ?? "default";
  const authType: CaseAAuthType =
    input.authType ?? input.credentials.authType ?? (input.credentials.accessToken || input.credentials.refreshToken ? "oauth2" : "apiKey");
  const scopes = input.scopes ?? input.credentials.scopes ?? [];
  const expiresAt = input.expiresAt !== undefined ? parseExpiresAtMs(input.expiresAt) : parseExpiresAtMs(input.credentials.expiresAt);
  const status: CaseAConnectionStatus = input.status ?? "connected";
  const lastCheckedAt = input.lastCheckedAt !== undefined ? input.lastCheckedAt : nowIso;
  const label = input.label ?? input.ref;

  const payloadToSeal: SealedConnectionCredentials = {
    ...input.credentials,
    app: input.app,
    authType,
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(scopes.length > 0 ? { scopes } : {}),
    workspaceId,
  };

  const sealed = await sealConnectionCredentials(payloadToSeal, connKey);

  const statement = db
    .prepare(
      `INSERT INTO px_connections (
        ref, project_id, env_name, workspace_id, app, auth_type, label,
        scopes_json, ciphertext_b64, iv_b64, key_hint, status,
        expires_at, refresh_lock_until, last_checked_at, updated_at, saved_for
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ? WHERE ${onlyWhere.sql}
      ON CONFLICT(project_id, ref) DO UPDATE SET
        env_name = excluded.env_name,
        workspace_id = excluded.workspace_id,
        app = excluded.app,
        auth_type = excluded.auth_type,
        label = excluded.label,
        scopes_json = excluded.scopes_json,
        ciphertext_b64 = excluded.ciphertext_b64,
        iv_b64 = excluded.iv_b64,
        key_hint = excluded.key_hint,
        status = excluded.status,
        expires_at = excluded.expires_at,
        refresh_lock_until = NULL,
        last_checked_at = excluded.last_checked_at,
        updated_at = excluded.updated_at,
        saved_for = excluded.saved_for`,
    )
    .bind(
      input.ref,
      projectId,
      envName,
      workspaceId,
      input.app,
      authType,
      label,
      JSON.stringify(scopes),
      sealed.ciphertextB64,
      sealed.ivB64,
      sealed.keyHint,
      status,
      expiresAt,
      lastCheckedAt,
      nowIso,
      input.savedFor ?? null,
      ...onlyWhere.values,
    );

  const record: ConnectionMetadataRecord = {
    ref: input.ref,
    projectId,
    envName,
    workspaceId,
    app: input.app,
    authType,
    label,
    scopes,
    keyHint: sealed.keyHint,
    status,
    expiresAt,
    lastCheckedAt,
    updatedAt: nowIso,
  };
  return { statement, record, ivB64: sealed.ivB64 };
}

function buildLookupCandidates(
  nameOrSelector: string | ConnectionLookupSelector,
  options: ResolveCaseAConnectionOptions,
): { candidates: string[]; targetApp?: string; targetWorkspaceId: string } {
  // The run's workspace is required (story 1.1): there is no default to fall back to.
  const defaultWs = options.workspaceId?.trim() ?? "";
  if (!defaultWs) {
    throw new Error("NO_WORKSPACE: the run has no verified workspace, so no connection is resolved");
  }
  if (typeof nameOrSelector === "string") {
    const trimmed = nameOrSelector.trim();
    const candidates = [trimmed];
    if (trimmed.startsWith("project:")) {
      candidates.push(trimmed.slice("project:".length));
    }
    // Another account of the app stands in only for the app's own name, never for a connection that is named (story 14.33).
    const plain = trimmed.replace(/^project:/, "");
    const namesApp = options.defaultApp === undefined || plain.toLowerCase() === options.defaultApp.toLowerCase();
    return {
      candidates,
      ...(namesApp ? { targetApp: options.defaultApp ?? plain } : {}),
      targetWorkspaceId: defaultWs,
    };
  }

  const scope = nameOrSelector.scope ?? "project";
  const ref = nameOrSelector.ref?.trim();
  const app = nameOrSelector.app?.trim() ?? options.defaultApp;
  // The run's workspace only (AD-S19): a selector's own workspaceId is never used to pick another tenant's connection.
  const wsId = defaultWs;
  const candidates: string[] = [];

  if (scope === "workspace") {
    if (app) {
      candidates.push(`workspace:${wsId}:${app}`);
      candidates.push(`workspace:${app}`);
    }
    if (ref) {
      candidates.push(ref);
    }
    if (app) {
      candidates.push(app);
    }
  } else {
    if (ref) {
      candidates.push(ref);
      candidates.push(`project:${ref}`);
    }
    // A named connection is that one: the app's other accounts are looked at only when none is named (story 14.33).
    if (app && (!ref || ref === app)) {
      candidates.push(app);
      return { candidates, targetApp: app, targetWorkspaceId: wsId };
    }
    return { candidates, targetWorkspaceId: wsId };
  }

  return {
    candidates,
    targetApp: app,
    targetWorkspaceId: wsId,
  };
}

/**
 * The Case-A workspace rule (story 1.17). A px_connections row is usable by a run only when its `workspace_id` is the
 * run's own workspace or the project-shared value `default`, and, when the runtime knows the project id, its
 * `project_id` is that project. Ref lookups apply the same filter; the app fallback tries the run's workspace first, then
 * `default`, and never any other workspace. A connection held by another workspace (or project) is simply not found.
 */
export const SHARED_CONNECTION_WORKSPACE = "default";

async function findPxConnectionRow(
  db: D1Like,
  candidates: string[],
  targetApp: string | undefined,
  targetWorkspaceId: string,
  projectId: string | undefined,
  withoutProduction = false,
): Promise<PxConnectionRow | null> {
  await ensureConnectionsTable(db);
  const project = typeof projectId === "string" && projectId.trim().length > 0 ? projectId.trim() : undefined;
  const projectClause = project ? " AND project_id = ?3" : "";
  const withProject = (...values: unknown[]) => (project ? [...values, project] : values);
  for (const candidate of candidates) {
    const byRef = await db
      .prepare(`SELECT * FROM px_connections WHERE ref = ?1 AND workspace_id IN (?2, '${SHARED_CONNECTION_WORKSPACE}')${projectClause} LIMIT 1`)
      .bind(...withProject(candidate, targetWorkspaceId))
      .first<PxConnectionRow>();
    if (byRef && withoutProduction && byRef.env_name === "production") {
      throw new Error(`connection "${byRef.ref}" is saved for production only, so a run outside production does not use it`);
    }
    if (byRef) return byRef;
  }

  if (targetApp) {
    for (const workspace of [targetWorkspaceId, SHARED_CONNECTION_WORKSPACE]) {
      const byApp = await db
        .prepare(
          `SELECT * FROM px_connections WHERE app = ?1 AND workspace_id = ?2${projectClause}${withoutProduction ? " AND env_name <> 'production'" : ""} ORDER BY updated_at DESC LIMIT 1`,
        )
        .bind(...withProject(targetApp, workspace))
        .first<PxConnectionRow>();
      if (byApp) return byApp;
    }
  }

  return null;
}

async function emitConnectionExpiredTelemetry(
  db: D1Like | undefined,
  row: PxConnectionRow,
  reason: string,
  options: ResolveCaseAConnectionOptions,
): Promise<void> {
  const nowIso = new Date().toISOString();
  if (options.onConnectionExpired) {
    await options.onConnectionExpired({
      type: "connection.expired",
      ref: row.ref,
      app: row.app,
      workspaceId: row.workspace_id,
      reason,
      timestamp: nowIso,
    });
  }
  if (!db) return;
  try {
    await insertStructuredLog(
      db,
      {
        level: "warn",
        message: `connection.expired: Connection "${row.ref}" (${row.app}) expired: ${reason}`,
        runId: options.runId ?? null,
        workflowId: options.workflowId ?? null,
        revision: options.revision ?? null,
        nodeId: options.nodeId ?? null,
        brickId: `int:${row.app}`,
        workspaceId: options.workspaceId || row.workspace_id,
        fields: {
          event: "connection.expired",
          ref: row.ref,
          app: row.app,
          status: "expired",
          reason,
          pxEnv: options.envName === "production" ? "production" : "preview",
        },
      },
      {
        secretValues: options.trackedSecrets,
      },
      options.telemetryWrite ?? {},
    );
  } catch {
    // Ignore if px_logs table is not initialized on standalone DB
  }
}

export async function sealWorkspaceCredentialsWithAad(credentials: SealedConnectionCredentials, workspaceId: string, rawKeyMaterial?: string): Promise<string> {
  const key = await deriveConnectionVaultKey(rawKeyMaterial);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(workspaceId);
  const encoded = new TextEncoder().encode(JSON.stringify(credentials));
  const encryptedBuffer = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, encoded);
  return JSON.stringify({
    v: 1,
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(encryptedBuffer)),
  });
}

export async function unsealWorkspaceCredentialsWithAad(
  sealedEnvelope: string,
  workspaceId: string,
  rawKeyMaterial?: string,
): Promise<SealedConnectionCredentials> {
  let parsedEnvelope: { iv?: string; ct?: string };
  try {
    parsedEnvelope = JSON.parse(sealedEnvelope) as { iv?: string; ct?: string };
  } catch {
    throw new Error(`WORKSPACE_CREDENTIAL_INTEGRITY_ERROR: Malformed sealed_credentials envelope for workspace "${workspaceId}"`);
  }
  if (typeof parsedEnvelope.iv !== "string" || typeof parsedEnvelope.ct !== "string") {
    throw new Error(`WORKSPACE_CREDENTIAL_INTEGRITY_ERROR: Missing IV or ciphertext in sealed_credentials for workspace "${workspaceId}"`);
  }
  const key = await deriveConnectionVaultKey(rawKeyMaterial);
  const iv = fromBase64(parsedEnvelope.iv);
  const ciphertext = fromBase64(parsedEnvelope.ct);
  const aad = new TextEncoder().encode(workspaceId);

  let decryptedBuffer: ArrayBuffer;
  try {
    decryptedBuffer = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ciphertext);
  } catch {
    throw new Error(`WORKSPACE_CREDENTIAL_INTEGRITY_ERROR: AES-GCM authentication failed for workspace "${workspaceId}" (AAD mismatch or tampered ciphertext)`);
  }

  const text = new TextDecoder().decode(decryptedBuffer);
  return JSON.parse(text) as SealedConnectionCredentials;
}

interface IntConnectionD1Row {
  id: string;
  workspace_id: string;
  provider: string;
  external_account_id: string | null;
  account_label: string | null;
  sealed_credentials: string;
  scopes: string;
  status: CaseAConnectionStatus;
  expires_at: number | null;
  refresh_lock_until: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * The workspace's connection for a provider: there is one. A `name` it is asked for by (its id, account or label) must be that
 * one's; another name is a connection the workspace does not have (story 14.33).
 */
export async function resolveCaseBWorkspaceConnection(
  providerRaw: string,
  options: ResolveCaseAConnectionOptions,
  name?: string,
): Promise<Record<string, unknown>> {
  const db = options.db;
  const provider = providerRaw.trim().toLowerCase();
  // Immutable RunContext.workspaceId: never trust caller-supplied selector/node/payload workspaceId
  const workspaceId = (options.workspaceId ?? "").trim();
  if (!workspaceId) {
    throw new Error(`NO_WORKSPACE: the run has no verified workspace, so no workspace connection for provider "${provider}" is resolved`);
  }

  if (!db) {
    throw new Error(
      `WORKSPACE_CONNECTION_NOT_FOUND: No D1 binding available to resolve workspace connection for provider "${provider}" in workspace "${workspaceId}"`,
    );
  }

  let row: IntConnectionD1Row | null = null;
  try {
    row = await db
      .prepare(
        `SELECT id, workspace_id, provider, external_account_id, account_label,
                sealed_credentials, scopes, status, expires_at, refresh_lock_until, created_at, updated_at
         FROM int_connections
         WHERE workspace_id = ? AND provider = ?
         LIMIT 1`,
      )
      .bind(workspaceId, provider)
      .first<IntConnectionD1Row>();
  } catch {
    row = null;
  }

  if (!row) {
    throw new Error(`WORKSPACE_CONNECTION_NOT_FOUND: No workspace connection found for provider "${provider}" in workspace "${workspaceId}"`);
  }
  const wanted = name?.trim() ?? "";
  if (wanted && wanted.toLowerCase() !== provider && ![row.id, row.external_account_id, row.account_label].includes(wanted)) {
    throw new Error(`WORKSPACE_CONNECTION_NOT_FOUND: The connection for provider "${provider}" in workspace "${workspaceId}" is not "${wanted}"`);
  }

  if (row.status === "revoked") {
    throw new Error(`CONNECTION_EXPIRED: Workspace connection for provider "${provider}" in workspace "${workspaceId}" has been revoked`);
  }

  // Unseal verifying AES-GCM AAD === workspaceId
  const decrypted = await unsealWorkspaceCredentialsWithAad(row.sealed_credentials, workspaceId, options.connKey);

  if (options.trackedSecrets) {
    collectSecretStringsFromValue(decrypted, options.trackedSecrets);
  }

  const nowMs = options.now ? options.now() : Date.now();
  const expiresAt = parseExpiresAtMs(row.expires_at) ?? parseExpiresAtMs(decrypted.expiresAt);
  const refreshToken = typeof decrypted.refreshToken === "string" && decrypted.refreshToken.trim().length > 0 ? decrypted.refreshToken.trim() : undefined;

  const isExpiringOrExpired = row.status === "expired" || (expiresAt !== null && expiresAt <= nowMs + OAUTH_REFRESH_BUFFER_MS);

  if (isExpiringOrExpired) {
    if (!refreshToken) {
      await db
        .prepare("UPDATE int_connections SET status = 'expired', updated_at = ? WHERE workspace_id = ? AND provider = ?")
        .bind(new Date(nowMs).toISOString(), workspaceId, provider)
        .run();
      throw new Error(`CONNECTION_EXPIRED: Workspace connection for provider "${provider}" in workspace "${workspaceId}" is expired and has no refresh token`);
    }

    const lockKey = `ws:${workspaceId}:${provider}`;
    const existingPromise = activeRefreshPromises.get(lockKey);
    if (existingPromise) {
      const shared = await existingPromise;
      // Another run is refreshing it: this run redacts the new token too.
      if (options.trackedSecrets) collectSecretStringsFromValue(shared, options.trackedSecrets);
      return shared;
    }

    const refreshTask = (async (): Promise<Record<string, unknown>> => {
      try {
        const lockUntil = nowMs + REFRESH_LOCK_DURATION_MS;
        await db
          .prepare(
            "UPDATE int_connections SET refresh_lock_until = ? WHERE workspace_id = ? AND provider = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)",
          )
          .bind(lockUntil, workspaceId, provider, nowMs)
          .run();

        const tokenUrl =
          (typeof decrypted.tokenUrl === "string" && decrypted.tokenUrl.trim()) ||
          options.tokenUrlByApp?.[provider] ||
          `https://oauth.${provider}.com/oauth/token`;

        const form = new URLSearchParams();
        form.set("grant_type", "refresh_token");
        form.set("refresh_token", refreshToken);
        if (typeof decrypted.clientId === "string" && decrypted.clientId.trim()) {
          form.set("client_id", decrypted.clientId.trim());
        }
        if (typeof decrypted.clientSecret === "string" && decrypted.clientSecret.trim()) {
          form.set("client_secret", decrypted.clientSecret.trim());
        }

        const fetcher = options.oauthFetcher ?? globalThis.fetch;
        const response = await fetcher(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: form.toString(),
        });

        const rawText = await response.text();
        let parsedTokenBody: Record<string, unknown> = {};
        try {
          const json = JSON.parse(rawText);
          if (typeof json === "object" && json !== null && !Array.isArray(json)) {
            parsedTokenBody = json as Record<string, unknown>;
          }
        } catch {
          parsedTokenBody = {};
        }

        if (refreshFailed(response, parsedTokenBody)) {
          const errCode = typeof parsedTokenBody.error === "string" ? parsedTokenBody.error : `http_${response.status}`;
          await db
            .prepare("UPDATE int_connections SET status = 'expired', refresh_lock_until = NULL, updated_at = ? WHERE workspace_id = ? AND provider = ?")
            .bind(new Date(nowMs).toISOString(), workspaceId, provider)
            .run();
          throw new Error(`CONNECTION_EXPIRED: OAuth2 token refresh failed (${errCode}) for workspace "${workspaceId}" provider "${provider}"`);
        }

        const newAccessToken = String(parsedTokenBody.access_token ?? parsedTokenBody.accessToken ?? decrypted.accessToken ?? "");
        const newRefreshToken = String(parsedTokenBody.refresh_token ?? parsedTokenBody.refreshToken ?? refreshToken);
        const expiresInSec = typeof parsedTokenBody.expires_in === "number" && Number.isFinite(parsedTokenBody.expires_in) ? parsedTokenBody.expires_in : 3600;
        const newExpiresAt = typeof parsedTokenBody.expires_at === "number" ? parsedTokenBody.expires_at : nowMs + expiresInSec * 1000;

        const updatedCredentials: SealedConnectionCredentials = {
          ...decrypted,
          app: provider,
          provider,
          authType: "oauth2",
          accessToken: newAccessToken,
          token: newAccessToken,
          refreshToken: newRefreshToken,
          expiresAt: newExpiresAt,
          workspaceId,
        };

        if (options.trackedSecrets) {
          collectSecretStringsFromValue(updatedCredentials, options.trackedSecrets);
        }

        const resealedEnvelope = await sealWorkspaceCredentialsWithAad(updatedCredentials, workspaceId, options.connKey);

        await db
          .prepare(
            `UPDATE int_connections
             SET sealed_credentials = ?,
                 status = 'connected',
                 expires_at = ?,
                 refresh_lock_until = NULL,
                 updated_at = ?
             WHERE workspace_id = ? AND provider = ?`,
          )
          .bind(resealedEnvelope, newExpiresAt, new Date(nowMs).toISOString(), workspaceId, provider)
          .run();

        return {
          ...updatedCredentials,
          app: provider,
          provider,
          workspaceId,
          status: "connected",
        };
      } finally {
        activeRefreshPromises.delete(lockKey);
      }
    })();

    activeRefreshPromises.set(lockKey, refreshTask);
    return refreshTask;
  }

  return {
    ...decrypted,
    app: provider,
    provider,
    workspaceId,
    status: row.status,
    ...(expiresAt !== null ? { expiresAt } : {}),
  };
}

export async function resolveCaseAConnection(
  nameOrSelector: string | ConnectionLookupSelector,
  options: ResolveCaseAConnectionOptions,
): Promise<Record<string, unknown>> {
  if (typeof nameOrSelector === "object" && nameOrSelector.scope === "workspace") {
    const provider = nameOrSelector.app ?? options.defaultApp ?? "";
    return resolveCaseBWorkspaceConnection(provider, options, nameOrSelector.ref);
  }
  const db = options.db;
  if (!db) {
    const label = typeof nameOrSelector === "string" ? nameOrSelector : (nameOrSelector.ref ?? nameOrSelector.app ?? "unknown");
    throw new Error(`connection "${label}" was not provided`);
  }

  const { candidates, targetApp, targetWorkspaceId } = buildLookupCandidates(nameOrSelector, options);
  const row = await findPxConnectionRow(
    db,
    candidates,
    targetApp,
    targetWorkspaceId,
    options.projectId,
    options.separateProduction === true && options.envName !== "production",
  );
  if (!row) {
    const label = candidates[0] ?? targetApp ?? "unknown";
    throw new Error(`connection "${label}" was not found in px_connections`);
  }

  if (row.status === "revoked") {
    throw new Error(`CONNECTION_EXPIRED: Connection "${row.ref}" for app "${row.app}" has been revoked`);
  }

  requireSavedFor(row, options.use, options.savedAddresses === true);

  const decrypted = await unsealConnectionCredentials(row.ciphertext_b64, row.iv_b64, options.connKey);

  if (options.trackedSecrets) {
    collectSecretStringsFromValue(decrypted, options.trackedSecrets);
  }

  const nowMs = options.now ? options.now() : Date.now();
  const expiresAt = parseExpiresAtMs(row.expires_at) ?? parseExpiresAtMs(decrypted.expiresAt);
  const refreshToken = typeof decrypted.refreshToken === "string" && decrypted.refreshToken.trim().length > 0 ? decrypted.refreshToken.trim() : undefined;

  const isExpiringOrExpired = row.status === "expired" || (expiresAt !== null && expiresAt <= nowMs + OAUTH_REFRESH_BUFFER_MS);

  if (isExpiringOrExpired) {
    if (!refreshToken) {
      await db
        .prepare("UPDATE px_connections SET status = 'expired', updated_at = ? WHERE project_id = ? AND ref = ? AND iv_b64 = ?")
        .bind(new Date(nowMs).toISOString(), row.project_id, row.ref, row.iv_b64)
        .run();
      await emitConnectionExpiredTelemetry(db, row, "OAuth2 token expired and no refresh_token is available", options);
      throw new Error(`CONNECTION_EXPIRED: Connection "${row.ref}" for app "${row.app}" is expired and has no refresh token`);
    }

    // An in-flight refresh is shared only by runs that read the same stored credential (its IV is its own): never with another
    // project's, also not with a later project of the same name.
    const refreshKey = `px_connections:${row.project_id}:${row.ref}:${row.iv_b64}`;
    const existingPromise = activeRefreshPromises.get(refreshKey);
    if (existingPromise) {
      const shared = await existingPromise;
      // Another run is refreshing it: this run redacts the new token too.
      if (options.trackedSecrets) collectSecretStringsFromValue(shared, options.trackedSecrets);
      return shared;
    }

    const refreshTask = (async (): Promise<Record<string, unknown>> => {
      try {
        const madeWith = typeof decrypted.oauthClientId === "string" ? decrypted.oauthClientId : "";
        const client = madeWith ? ((await options.oauthClients?.(row.app, madeWith)) ?? null) : null;
        if (madeWith && !client) {
          await db
            .prepare("UPDATE px_connections SET status = 'expired', updated_at = ? WHERE project_id = ? AND ref = ? AND iv_b64 = ?")
            .bind(new Date(nowMs).toISOString(), row.project_id, row.ref, row.iv_b64)
            .run();
          const reason = "the OAuth client it was signed in with was replaced or removed; sign in again";
          await emitConnectionExpiredTelemetry(db, row, reason, options);
          throw new Error(`CONNECTION_EXPIRED: Connection "${row.ref}" for app "${row.app}" can't be renewed: ${reason}`);
        }
        if (client && options.trackedSecrets) {
          options.trackedSecrets.add(client.clientSecret);
          // As it stands in the request's body.
          options.trackedSecrets.add(new URLSearchParams([["", client.clientSecret]]).toString().slice(1));
        }
        const ownTokenUrl = client?.tokenUrl || (typeof decrypted.tokenUrl === "string" && decrypted.tokenUrl.trim());
        // The guess below is for apps of the catalog. An imported API's name says nothing about where it is.
        if (!ownTokenUrl && options.use?.imported) {
          throw new Error(
            `CONNECTION_EXPIRED: Connection "${row.ref}" for app "${row.app}" is expired, and it was saved without the address to renew it at. Save it again.`,
          );
        }
        const lockUntil = nowMs + REFRESH_LOCK_DURATION_MS;
        await db
          .prepare(
            "UPDATE px_connections SET refresh_lock_until = ? WHERE project_id = ? AND ref = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)",
          )
          .bind(lockUntil, row.project_id, row.ref, nowMs)
          .run();

        const tokenUrl = ownTokenUrl || options.tokenUrlByApp?.[row.app] || `https://oauth.${row.app}.com/oauth/token`;

        const form = new URLSearchParams();
        form.set("grant_type", "refresh_token");
        form.set("refresh_token", refreshToken);
        if (client) {
          form.set("client_id", client.clientId);
          form.set("client_secret", client.clientSecret);
        }
        if (!client && typeof decrypted.clientId === "string" && decrypted.clientId.trim()) {
          form.set("client_id", decrypted.clientId.trim());
        }
        if (!client && typeof decrypted.clientSecret === "string" && decrypted.clientSecret.trim()) {
          form.set("client_secret", decrypted.clientSecret.trim());
        }

        const fetcher = options.oauthFetcher ?? globalThis.fetch;
        const response = await fetcher(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: form.toString(),
          ...(client ? { redirect: "manual" as const } : {}),
        });

        const rawText = await response.text();
        let parsedTokenBody: Record<string, unknown> = {};
        try {
          const json = JSON.parse(rawText);
          if (typeof json === "object" && json !== null && !Array.isArray(json)) {
            parsedTokenBody = json as Record<string, unknown>;
          }
        } catch {
          parsedTokenBody = {};
        }

        if (refreshFailed(response, parsedTokenBody)) {
          const errCode = typeof parsedTokenBody.error === "string" ? parsedTokenBody.error : `http_${response.status}`;
          await db
            .prepare("UPDATE px_connections SET status = 'expired', refresh_lock_until = NULL, updated_at = ? WHERE project_id = ? AND ref = ? AND iv_b64 = ?")
            .bind(new Date(nowMs).toISOString(), row.project_id, row.ref, row.iv_b64)
            .run();
          await emitConnectionExpiredTelemetry(db, row, `Token refresh failed with ${errCode} (HTTP ${response.status})`, options);
          throw new Error(`CONNECTION_EXPIRED: OAuth2 token refresh failed (${errCode}) for connection "${row.ref}"`);
        }

        const newAccessToken = String(parsedTokenBody.access_token ?? parsedTokenBody.accessToken ?? decrypted.accessToken ?? "");
        const newRefreshToken = String(parsedTokenBody.refresh_token ?? parsedTokenBody.refreshToken ?? refreshToken);
        const expiresInSec = typeof parsedTokenBody.expires_in === "number" && Number.isFinite(parsedTokenBody.expires_in) ? parsedTokenBody.expires_in : 3600;
        const newExpiresAt = typeof parsedTokenBody.expires_at === "number" ? parsedTokenBody.expires_at : nowMs + expiresInSec * 1000;

        const updatedCredentials: SealedConnectionCredentials = {
          ...decrypted,
          app: row.app,
          authType: "oauth2",
          accessToken: newAccessToken,
          token: newAccessToken,
          refreshToken: newRefreshToken,
          expiresAt: newExpiresAt,
        };

        if (options.trackedSecrets) {
          collectSecretStringsFromValue(updatedCredentials, options.trackedSecrets);
        }

        // Written only over the credential this refresh read: one saved meanwhile stays, and a deleted one stays deleted.
        const write = await prepareSealedConnection(
          db,
          {
            ref: row.ref,
            projectId: row.project_id,
            envName: row.env_name,
            workspaceId: row.workspace_id,
            app: row.app,
            authType: "oauth2",
            label: row.label,
            scopes: (() => {
              try {
                return JSON.parse(row.scopes_json) as string[];
              } catch {
                return [];
              }
            })(),
            status: "connected",
            expiresAt: newExpiresAt,
            lastCheckedAt: new Date(nowMs).toISOString(),
            savedFor: row.saved_for ?? null,
            credentials: updatedCredentials,
          },
          options.connKey,
          {
            sql: "EXISTS (SELECT 1 FROM px_connections WHERE project_id = ? AND ref = ? AND iv_b64 = ?)",
            values: [row.project_id, row.ref, row.iv_b64],
          },
        );
        const saved = await write.statement.run();
        if (Number(saved.meta?.changes ?? 0) === 0) {
          activeRefreshPromises.delete(refreshKey);
          return resolveCaseAConnection(nameOrSelector, options);
        }

        return {
          ...updatedCredentials,
          ref: row.ref,
          app: row.app,
          status: "connected",
        };
      } finally {
        activeRefreshPromises.delete(refreshKey);
      }
    })();

    activeRefreshPromises.set(refreshKey, refreshTask);
    return refreshTask;
  }

  return {
    ...decrypted,
    ref: row.ref,
    app: row.app,
    status: row.status,
    ...(expiresAt !== null ? { expiresAt } : {}),
  };
}
