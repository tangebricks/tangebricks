// Story 14.41: an organization's own OAuth clients, one per app: the client id and secret it got from the provider. The secret
// is sealed like every other secret and leaves this file only for a request to the catalog's token address of that app.
import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";
import type { OAuthClient, OAuthClientLookup } from "@tangebricks/runtime";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { getIntegrationOAuthConfig } from "./connection-oauth.ts";
import type { HeldProject } from "./held-project.ts";
import { openVaultValue, vaultKeyOf } from "./root-keys.ts";
import { encryptSecretValue } from "./secrets-vault.ts";

export interface OAuthClientInfo {
  app: string;
  clientId: string;
  updatedAt: string;
}

/** The catalog's apps a person can sign in to: the only ones a client can be saved for. */
export function signInApps(): string[] {
  const slugs = new Set([...Object.keys((shippedCatalog as { integrations?: object }).integrations ?? {}), ...Object.keys(shippedCatalog.nodePacks ?? {})]);
  return [...slugs].filter((app) => getIntegrationOAuthConfig(app) !== null).sort();
}

export async function listOAuthClients(db: D1Like, orgId: string): Promise<OAuthClientInfo[]> {
  const rows = await db
    .prepare("SELECT app, client_id, updated_at FROM studio_oauth_clients WHERE org_id = ? ORDER BY app")
    .bind(orgId)
    .all<{ app: string; client_id: string; updated_at: string }>();
  return (rows.results ?? []).map((r) => ({ app: r.app, clientId: r.client_id, updatedAt: r.updated_at }));
}

/** A saved client this Studio can't open: its key was changed. */
export const OAUTH_CLIENT_UNREADABLE = "OAUTH_CLIENT_UNREADABLE";

/** The id of the organization's client for an app, or null. */
export async function oauthClientId(db: D1Like, orgId: string, app: string): Promise<string | null> {
  const row = await db.prepare("SELECT client_id FROM studio_oauth_clients WHERE org_id = ? AND app = ?").bind(orgId, app).first<{ client_id: string }>();
  return row?.client_id ?? null;
}

/** Saves or replaces it; false when the organization is gone, so no secret outlives it. */
export async function saveOAuthClient(
  env: StudioApiEnv,
  p: { orgId: string; app: string; clientId: string; clientSecret: string; userId: string; nowIso: string },
): Promise<boolean> {
  const sealed = await encryptSecretValue(p.clientSecret, vaultKeyOf(env));
  const saved = await env.STUDIO_DB.prepare(
    `INSERT INTO studio_oauth_clients (org_id, app, client_id, ciphertext_b64, iv_b64, updated_by, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM studio_orgs WHERE id = ?)
     ON CONFLICT(org_id, app) DO UPDATE SET client_id = excluded.client_id, ciphertext_b64 = excluded.ciphertext_b64,
       iv_b64 = excluded.iv_b64, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  )
    .bind(p.orgId, p.app, p.clientId, sealed.ciphertextB64, sealed.ivB64, p.userId, p.nowIso, p.orgId)
    .run();
  return Number(saved.meta?.changes ?? 0) > 0;
}

/** Deletes it; the id it had, or null when there was none. */
export async function deleteOAuthClient(db: D1Like, orgId: string, app: string): Promise<string | null> {
  const row = await db
    .prepare("DELETE FROM studio_oauth_clients WHERE org_id = ? AND app = ? RETURNING client_id")
    .bind(orgId, app)
    .first<{ client_id: string }>();
  return row?.client_id ?? null;
}

/** The organization's client for an app, opened, if it still is `clientId`; with the catalog's token address and no other. */
export async function openOAuthClient(env: StudioApiEnv, orgId: string, app: string, clientId: string): Promise<OAuthClient | null> {
  const oauth = getIntegrationOAuthConfig(app);
  if (!oauth) return null;
  const row = await env.STUDIO_DB.prepare("SELECT ciphertext_b64, iv_b64 FROM studio_oauth_clients WHERE org_id = ? AND app = ? AND client_id = ?")
    .bind(orgId, app, clientId)
    .first<{ ciphertext_b64: string; iv_b64: string }>();
  if (!row) return null;
  let clientSecret: string;
  try {
    clientSecret = await openVaultValue(env, row.ciphertext_b64, row.iv_b64);
  } catch {
    throw new Error(
      `${OAUTH_CLIENT_UNREADABLE}: Studio can't read the saved OAuth client for "${app}". The people who run this Studio may still have the key it was saved with; otherwise an owner or admin has to save it again.`,
    );
  }
  return { clientId, clientSecret, tokenUrl: oauth.tokenUrl };
}

/** What a run of the project renews its sign-ins with: the clients of the organization the project is in now. */
export function projectOAuthClients(env: StudioApiEnv, held: HeldProject): OAuthClientLookup {
  return async (app, clientId) => {
    const row = await held.db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(held.project).first<{ org_id: string }>();
    return row ? openOAuthClient(env, row.org_id, app, clientId) : null;
  };
}

export const OAUTH_CLIENT_MISSING = (app: string, callbackUrl: string) => ({
  error: {
    code: "OAUTH_CLIENT_MISSING",
    message: `Signing in to "${app}" needs an OAuth client from ${app}. An owner or admin of the organization can add its client id and secret on the Connections page. Or save a key instead.`,
    app,
    callbackUrl,
  },
});

export const OAUTH_CLIENT_CHANGED = (app: string) => ({
  error: {
    code: "OAUTH_CLIENT_CHANGED",
    message: `The OAuth client for "${app}" was replaced or removed after this sign-in began. Nothing was connected. Start again.`,
  },
});

/** What an agent that asks for a connection is told about signing in to the app; null for an app that has no sign-in. */
export async function signInNote(db: D1Like, orgId: string, app: string): Promise<{ available: boolean; message: string } | null> {
  if (!getIntegrationOAuthConfig(app)) return null;
  return (await oauthClientId(db, orgId, app))
    ? { available: true, message: `A person can sign in to ${app} in Studio.` }
    : { available: false, message: OAUTH_CLIENT_MISSING(app, "").error.message };
}
