// Story 14.27: saving a credential under a ref. A ref can have up to three rows: the value deploys get (studio_secret_vault),
// the connection runs use (px_connections) and what Studio lists (studio_connections_metadata). They are read together and
// written in one batch, and a new value keeps everything the request does not name.
import { addressForNewKey } from "./key-addresses.ts";
import { HTTPException } from "hono/http-exception";
import type { D1Like } from "@tangebricks/sdk";
import { prepareSealedConnection } from "@tangebricks/runtime";
import type { SealedConnectionCredentials } from "@tangebricks/runtime";
import { getBlueprintStub } from "./blueprint-stub.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { recordStudioAuditLog } from "./auth.ts";
import type { StudioCaller } from "./auth.ts";
import { holdsProject, projectRemoved } from "./project-claim.ts";
import { connectionEnvOf, normalScope } from "./secret-scope.ts";
import { connectionKeyOf, openConnection, vaultKeyOf } from "./root-keys.ts";
import { encryptSecretValue } from "./secrets-vault.ts";

interface HeldVault {
  kind: "api_key" | "webhook_secret" | "brick_secret";
  label: string;
  app_or_brick: string;
  env_scope: string;
  iv_b64: string;
}
interface HeldMetadata {
  app: string;
  auth_type: string;
  label: string;
  env_scope: string;
  scopes_json: string;
}
interface HeldConnection {
  app: string;
  auth_type: string;
  label: string;
  env_name: string;
  workspace_id: string;
  scopes_json: string;
  ciphertext_b64: string;
  iv_b64: string;
}

/** What the project already keeps under a ref; each part is null when there is no such row. */
export interface HeldSecret {
  vault: HeldVault | null;
  metadata: HeldMetadata | null;
  connection: HeldConnection | null;
  /** The fields a new value keeps; null when the ref is new. */
  kept: { app: string; label: string; authType: string | null; envScope: string; workspaceId: string; scopes: string[] } | null;
}

function scopesOf(json: string | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export async function readHeldSecret(db: D1Like, project: string, ref: string): Promise<HeldSecret> {
  const of = (sql: string) => db.prepare(`${sql} WHERE project_id = ? AND ref = ? LIMIT 1`).bind(project, ref);
  const [v, m, p] = await db.batch([
    of("SELECT kind, label, app_or_brick, env_scope, iv_b64 FROM studio_secret_vault"),
    of("SELECT app, auth_type, label, env_scope, scopes_json FROM studio_connections_metadata"),
    of("SELECT app, auth_type, label, env_name, workspace_id, scopes_json, ciphertext_b64, iv_b64 FROM px_connections"),
  ]);
  const vault = (v?.results?.[0] ?? null) as HeldVault | null;
  const metadata = (m?.results?.[0] ?? null) as HeldMetadata | null;
  const connection = (p?.results?.[0] ?? null) as HeldConnection | null;
  const named = connection ?? metadata;
  const kept =
    vault || named
      ? {
          app: named?.app ?? vault!.app_or_brick,
          label: named?.label ?? vault!.label,
          authType: named?.auth_type ?? null,
          envScope: normalScope(vault?.env_scope ?? metadata?.env_scope ?? (connection?.env_name === "production" ? "production" : "all")),
          workspaceId: connection?.workspace_id ?? "default",
          scopes: scopesOf((connection ?? metadata)?.scopes_json),
        }
      : null;
  return { vault, metadata, connection, kept };
}

/** An auth type apart from its spelling: "api-key", "api_key" and "apiKey" are one. */
const plainAuthType = (authType: string) => authType.toLowerCase().replace(/[-_]/g, "");
export const isWebhookAuthType = (authType: string) => /^(webhook|hmac)/i.test(authType);

/** The fields that carry a connection's one value, and those that say how to send it. Anything else is a second value. */
const VALUE_FIELDS = ["accessToken", "apiKey", "secret", "webhookSecret", "signingSecret", "token"] as const;
const SETTING_FIELDS = ["headerName", "prefix", "in", "queryParam", "tokenType"] as const;
const DESCRIBING_FIELDS = new Set<string>(["app", "authType", "scopes", "workspaceId", "expiresAt", "provider"]);

export type WriteRefusal = { ok: false; status: 409 | 422; error: { code: string; message: string } };

/**
 * The credentials one new value makes for a connection that exists: the same fields, holding the new value, and its header
 * settings. A connection one value cannot stand for (a sign-in, a user name and password, a key pair) is refused, so the
 * working credential stays.
 */
export async function credentialsForNewValue(
  held: HeldSecret,
  ref: string,
  value: string,
  authType: string,
  env: StudioApiEnv,
): Promise<{ ok: true; credentials: SealedConnectionCredentials } | WriteRefusal> {
  const fresh: SealedConnectionCredentials = isWebhookAuthType(authType)
    ? { webhookSecret: value, signingSecret: value }
    : authType === "bearer" || authType === "oauth2"
      ? { accessToken: value, token: value }
      : { apiKey: value, token: value };
  if (!held.connection) return { ok: true, credentials: fresh };
  if (held.connection.auth_type === "oauth2") {
    return refused("CONNECTION_USES_SIGN_IN", `"${ref}" is connected by signing in to ${held.connection.app}, so one key can't replace it. Sign in again.`);
  }
  let current: SealedConnectionCredentials;
  try {
    current = await openConnection(env, held.connection);
  } catch {
    // The stored credential can't be read any more: the new value is the repair, where one value is all there was.
    if (plainAuthType(held.connection.auth_type) === "basic") {
      return refused("CONNECTION_HAS_SEVERAL_VALUES", `"${ref}" needs a user name and a password. Save both together.`);
    }
    return { ok: true, credentials: fresh };
  }
  if (singleValueOf(current) === null && Object.keys(current).some((f) => !DESCRIBING_FIELDS.has(f) && current[f])) {
    return refused("CONNECTION_HAS_SEVERAL_VALUES", `"${ref}" holds more than one value, so one key can't replace it. Save all of its credentials together.`);
  }
  if (isWebhookAuthType(authType) !== isWebhookAuthType(held.connection.auth_type)) return { ok: true, credentials: fresh };
  const settings = Object.fromEntries(SETTING_FIELDS.filter((f) => current[f] !== undefined).map((f) => [f, current[f]]));
  const same = Object.fromEntries(VALUE_FIELDS.filter((f) => typeof current[f] === "string").map((f) => [f, value]));
  return { ok: true, credentials: { ...fresh, ...same, ...settings } };
}

const refused = (code: string, message: string): WriteRefusal => ({ ok: false, status: 409, error: { code, message } });

/**
 * The credentials a connection route saves, and the vault row that goes with them. One value for a connection that keeps its
 * auth type goes through credentialsForNewValue; named credentials, or a named other auth type, replace it whole. A ref
 * deploys also read keeps the two in step, so its credentials must be one value.
 */
export async function credentialsForConnection(
  held: HeldSecret,
  input: { ref: string; authType: string; value: string | undefined; credentials: Record<string, unknown> | undefined },
  env: StudioApiEnv,
): Promise<{ ok: true; credentials: SealedConnectionCredentials; vault: SecretWrite["vault"] } | WriteRefusal> {
  const { ref, authType, value } = input;
  let credentials: SealedConnectionCredentials;
  if (input.credentials && Object.keys(input.credentials).length > 0) {
    credentials = { ...input.credentials };
  } else {
    if (!value && held.connection) {
      return { ok: false, status: 422, error: { code: "CREDENTIAL_REQUIRED", message: `Send the new value for "${ref}"; nothing was changed.` } };
    }
    if (held.connection && plainAuthType(held.connection.auth_type) === plainAuthType(authType)) {
      const next = await credentialsForNewValue(held, ref, value!, authType, env);
      if (!next.ok) return next;
      credentials = next.credentials;
    } else {
      const v = value ?? "";
      credentials = isWebhookAuthType(authType)
        ? { webhookSecret: v, signingSecret: v, secret: v }
        : authType === "bearer" || authType === "oauth2"
          ? { accessToken: v, token: v }
          : { apiKey: v, token: v };
    }
  }
  if (!held.vault) return { ok: true, credentials, vault: null };
  const single = singleValueOf(credentials);
  if (single === null) {
    return refused("SECRET_NEEDS_ONE_VALUE", `Deploys use "${ref}" as one value, so it can't hold several. Save these credentials under another ref.`);
  }
  return { ok: true, credentials, vault: { kind: held.vault.kind, value: single, label: held.vault.label, app: held.vault.app_or_brick } };
}

/** The one value of a credential, as deploys get it; null when it has none, several, or a field that is a second one. */
export function singleValueOf(credentials: Record<string, unknown>): string | null {
  const known = new Set<string>([...VALUE_FIELDS, ...SETTING_FIELDS, ...DESCRIBING_FIELDS]);
  const filled = Object.keys(credentials).filter((f) => credentials[f] !== undefined && credentials[f] !== null && credentials[f] !== "");
  if (filled.some((f) => !known.has(f))) return null;
  const values = new Set(VALUE_FIELDS.map((f) => credentials[f]).filter((v): v is string => typeof v === "string" && v.length > 0));
  return values.size === 1 ? [...values][0]! : null;
}

export interface SecretWrite {
  ref: string;
  app: string;
  authType: string;
  label: string;
  envScope: string;
  workspaceId: string;
  scopes: string[];
  credentials: SealedConnectionCredentials;
  expiresAt?: string | null;
  /** When the person signed in, for a connection made by signing in. */
  authorizedAt?: string;
  /** The value deploys get, with its kind and the names a deploy finds it by; null leaves the vault as it is. */
  vault: { kind: HeldVault["kind"]; value: string; label: string; app: string } | null;
}

/**
 * Writes the rows of one ref in one batch, only if the ref still is what `held` read: a save, a delete or a create-only seal
 * that got there first is never overwritten with what this request saw before it (`ok: false`, nothing written). The same
 * goes for a project that is no longer `orgId`'s, which is answered as a 404.
 */
export async function writeSecret(p: {
  env: StudioApiEnv;
  project: string;
  orgId: string;
  userId: string;
  held: HeldSecret;
  write: SecretWrite;
  nowIso: string;
}): Promise<{ ok: true; keyHint: string } | { ok: false }> {
  const { env, project, orgId, userId, held, write, nowIso } = p;
  const db = env.STUDIO_DB;
  const ivOf = (table: string) => `COALESCE((SELECT iv_b64 FROM ${table} WHERE project_id = ? AND ref = ?), '')`;
  const unchanged = {
    sql: `${ivOf("px_connections")} = ? AND ${ivOf("studio_secret_vault")} = ? AND (SELECT COUNT(*) FROM studio_connections_metadata WHERE project_id = ? AND ref = ?) = ?
      AND EXISTS (SELECT 1 FROM projects WHERE project_id = ? AND org_id = ?)`,
    values: [
      project,
      write.ref,
      held.connection?.iv_b64 ?? "",
      project,
      write.ref,
      held.vault?.iv_b64 ?? "",
      project,
      write.ref,
      held.metadata ? 1 : 0,
      project,
      orgId,
    ],
  };
  const connection = await prepareSealedConnection(
    db,
    {
      ref: write.ref,
      projectId: project,
      envName: connectionEnvOf(write.envScope),
      workspaceId: write.workspaceId,
      app: write.app,
      authType: write.authType,
      label: write.label,
      scopes: write.scopes,
      credentials: write.credentials,
      status: "connected",
      expiresAt: write.expiresAt ?? null,
      lastCheckedAt: nowIso,
      savedFor: await addressForNewKey(env, project, write.app),
    },
    connectionKeyOf(env),
    unchanged,
  );
  // The connection is the batch's first write; the others follow only when it was made.
  const written = {
    sql: "EXISTS (SELECT 1 FROM px_connections WHERE project_id = ? AND ref = ? AND iv_b64 = ?)",
    values: [project, write.ref, connection.ivB64],
  };
  const statements = [connection.statement];
  let keyHint = connection.record.keyHint;
  if (write.vault) {
    const sealed = await encryptSecretValue(write.vault.value, vaultKeyOf(env));
    keyHint = sealed.keyHint;
    statements.push(
      db
        .prepare(
          `INSERT INTO studio_secret_vault (
             id, org_id, project_id, ref, kind, label, app_or_brick, env_scope,
             ciphertext_b64, iv_b64, key_hint, status, created_by, updated_at
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', ?, ? WHERE ${written.sql}
           ON CONFLICT(project_id, ref) DO UPDATE SET
             kind = excluded.kind, label = excluded.label, app_or_brick = excluded.app_or_brick, env_scope = excluded.env_scope,
             ciphertext_b64 = excluded.ciphertext_b64, iv_b64 = excluded.iv_b64, key_hint = excluded.key_hint,
             status = 'valid', updated_at = excluded.updated_at`,
        )
        .bind(
          `vault_${project}_${write.ref}`,
          orgId,
          project,
          write.ref,
          write.vault.kind,
          write.vault.label,
          write.vault.app,
          write.envScope,
          sealed.ciphertextB64,
          sealed.ivB64,
          sealed.keyHint,
          userId,
          nowIso,
          ...written.values,
        ),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO studio_connections_metadata (
           id, org_id, project_id, ref, app, auth_type, label, env_scope, scopes_json,
           status, expires_at, last_checked_at, key_hint, created_by, updated_at, authorized_at
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?, ?, ?, ? WHERE ${written.sql}
         ON CONFLICT(project_id, ref) DO UPDATE SET
           app = excluded.app, auth_type = excluded.auth_type, label = excluded.label, env_scope = excluded.env_scope,
           scopes_json = excluded.scopes_json, status = 'connected', expires_at = excluded.expires_at,
           last_checked_at = excluded.last_checked_at, key_hint = excluded.key_hint, updated_at = excluded.updated_at,
           authorized_at = COALESCE(excluded.authorized_at, studio_connections_metadata.authorized_at)`,
      )
      .bind(
        `conn_${project}_${write.ref}`,
        orgId,
        project,
        write.ref,
        write.app,
        write.authType,
        write.label,
        write.envScope,
        JSON.stringify(write.scopes),
        write.expiresAt ?? null,
        nowIso,
        keyHint,
        userId,
        nowIso,
        write.authorizedAt ?? null,
        ...written.values,
      ),
  );
  const [first] = await db.batch(statements);
  if (Number(first?.meta?.changes ?? 0) > 0) return { ok: true, keyHint };
  if (await holdsProject(db, project, orgId)) return { ok: false };
  const { status, error } = projectRemoved(project);
  throw new HTTPException(status, { res: Response.json({ error }, { status }) });
}

/**
 * What a sign-in started from, kept at the end of its state: who may use the connection and where, or that there was none.
 * A sign-in that comes back to anything else is refused, so it never undoes a change made while the person was away.
 */
export async function signInBasis(held: HeldSecret): Promise<string> {
  const k = held.kept;
  const text = k ? JSON.stringify([k.workspaceId, k.envScope, k.app, held.vault !== null]) : "new";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A ref deploys read as one value can't become a sign-in; one that already is both can still sign in again. */
export function signInRefusal(held: HeldSecret, ref: string): WriteRefusal | null {
  if (!held.vault || held.connection?.auth_type === "oauth2") return null;
  return refused("SECRET_NEEDS_ONE_VALUE", `Deploys use "${ref}" as one value, so it can't be a sign-in. Connect the app under another ref.`);
}

export const changedMeanwhile = (ref: string) => ({
  error: {
    code: "SECRET_CHANGED_MEANWHILE",
    message: `"${ref}" was changed by another request at the same moment, so nothing was saved. Load it again and retry.`,
  },
});

/** For the audit row: what the saved credential is for, and each field the request changed. Never a value. */
export function auditOfWrite(held: HeldSecret, write: SecretWrite): Record<string, unknown> {
  const now = { app: write.app, authType: write.authType, envScope: write.envScope, workspaceId: write.workspaceId, scopes: write.scopes };
  const changed = Object.fromEntries(
    Object.entries(now)
      .filter(([field]) => held.kept && held.kept[field as keyof typeof now] !== null)
      .map(([field, to]) => [field, { from: held.kept![field as keyof typeof now], to }] as const)
      .filter(([, { from, to }]) => JSON.stringify(from) !== JSON.stringify(to)),
  );
  return { envScope: write.envScope, workspaceId: write.workspaceId, authType: write.authType, ...(Object.keys(changed).length > 0 ? { changed } : {}) };
}

/** The revision fields of a blueprint write's answer that Studio's page reads. */
export type BlueprintWriteAnswer = { revision?: unknown; state?: unknown; semanticHash?: unknown; readiness?: unknown };

/**
 * Binds or unbinds secret refs in the blueprint. A refusal is answered as one (with its audit row), so a saved secret that no
 * brick or step uses, or a deleted one still named by the blueprint, is never reported as done.
 */
export async function writeSecretRefs(p: {
  env: StudioApiEnv;
  project: string;
  orgId: string;
  role: string;
  caller: StudioCaller;
  /** The person's request, for the address in the audit row. */
  request: Request;
  action: "secret.bind" | "secret.unbind";
  ref: string;
  summary: string;
  ops: Array<Record<string, unknown>>;
  /** What the caller of the route is told; the blueprint's own reason follows. */
  refusal: { code: string; message: string };
}): Promise<{ ok: true; answer: BlueprintWriteAnswer } | { ok: false; status: 422 | 502; error: { code: string; message: string } }> {
  let status = 0;
  let body = null as (BlueprintWriteAnswer & { error?: { message?: unknown } }) | null;
  try {
    const res = await getBlueprintStub(p.env, p.project).fetch("http://blueprint-do/ops", {
      method: "POST",
      headers: { "content-type": "application/json", "x-studio-caller-role": p.role },
      body: JSON.stringify({ project: p.project, orgId: p.orgId, callerRole: p.role, author: p.caller.author, summary: p.summary, ops: p.ops }),
    });
    status = res.status;
    body = (await res.json().catch(() => null)) as typeof body;
  } catch {
    // Not reached: answered below like a refusal.
  }
  if (status === 200 && body) {
    const { revision, state, semanticHash, readiness } = body;
    return { ok: true, answer: { revision, state, semanticHash, readiness } };
  }
  const reason = typeof body?.error?.message === "string" ? ` ${body.error.message}` : "";
  await recordStudioAuditLog(p.env.STUDIO_DB, {
    request: p.request,
    orgId: p.orgId,
    projectId: p.project,
    actorType: "human",
    actorId: p.caller.userId,
    action: p.action,
    status: "failed",
    details: { ref: p.ref, code: p.refusal.code, httpStatus: status },
  });
  return { ok: false, status: status >= 400 && status < 500 ? 422 : 502, error: { code: p.refusal.code, message: `${p.refusal.message}${reason}` } };
}

/**
 * The organization a refused request is recorded in: the token's own, or the project's; never one the request names.
 * recordStudioAuditLog keeps the row short when the caller is not in that organization.
 */
export async function auditOrgOf(db: D1Like, caller: StudioCaller, project: string): Promise<string> {
  if (caller.kind === "mcp_token") return caller.orgId;
  const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(project).first<{ org_id: string }>();
  return row?.org_id ?? "unassigned";
}
