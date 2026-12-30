// Issue #218: what the OAuth sign-in of a connection is made of, moved from index.ts.
import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";
import { allowedOriginsFromEnv, isOriginAllowed } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { signInBasis } from "./secret-writes.ts";
import type { HeldSecret } from "./secret-writes.ts";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generateRandomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function computePkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

/**
 * An app's OAuth endpoints, from the shipped catalog: an integration's `auth` (type oauth2) or a node pack's
 * `auth.oauth2`. Null when the catalog gives no https authorize and token URL for it: Studio then offers no sign-in, and
 * never sends a user to a made-up URL.
 */
export function getIntegrationOAuthConfig(appSlug: string): {
  authorizationUrl: string;
  tokenUrl: string;
  defaultScopes: string[];
} | null {
  const integration = ((shippedCatalog as { integrations?: Record<string, unknown> }).integrations ?? {})[appSlug] as
    | {
        manifest?: {
          auth?: {
            type?: string;
            authorizeUrl?: string;
            tokenUrl?: string;
            scopes?: string[];
            oauth2?: { authorizeUrl?: string; tokenUrl?: string; scopes?: string[] };
          };
        };
      }
    | undefined;
  const pack = (shippedCatalog.nodePacks ?? {})[appSlug] as
    { manifest?: { auth?: { oauth2?: { authorizationUrl?: string; tokenUrl?: string; scopes?: string[] } } } } | undefined;
  const fromIntegration = integration?.manifest?.auth?.type === "oauth2" ? integration.manifest.auth : undefined;
  const fromPack = pack?.manifest?.auth?.oauth2;
  const authorizationUrl = fromIntegration?.authorizeUrl ?? fromIntegration?.oauth2?.authorizeUrl ?? fromPack?.authorizationUrl;
  const tokenUrl = fromIntegration?.tokenUrl ?? fromIntegration?.oauth2?.tokenUrl ?? fromPack?.tokenUrl;
  const isHttps = (value: string | undefined): value is string => {
    try {
      return Boolean(value) && new URL(value!).protocol === "https:";
    } catch {
      return false;
    }
  };
  if (!isHttps(authorizationUrl) || !isHttps(tokenUrl)) return null;
  return { authorizationUrl, tokenUrl, defaultScopes: fromIntegration?.scopes ?? fromIntegration?.oauth2?.scopes ?? fromPack?.scopes ?? [] };
}

/**
 * Studio's own OAuth callback URL for an app, on the origin the person's browser has Studio open at: only there does it send
 * the session cookie the callback asks for. That is the request's own origin, or, when a proxy in between rewrote the host,
 * the page's, if Studio accepts it. Sec-Fetch-Site says the page and the request share an origin; a browser leaves it out on
 * plain http, and names the page of a GET only as its referrer. An accepted
 * page on another origin than Studio is expected to forward `/api`.
 */
export function studioOAuthCallbackUrl(request: Request, env: unknown, appSlug: string): string {
  return `${studioOriginOf(request, env)}/api/connections/oauth/${encodeURIComponent(appSlug)}/callback`;
}

/** The origin of studioOAuthCallbackUrl. */
export function studioOriginOf(request: Request, env: unknown): string {
  const page = request.headers.get("origin") ?? request.headers.get("referer");
  const proxied = (request.headers.get("sec-fetch-site") ?? "same-origin") === "same-origin" && isOriginAllowed(page, request.url, allowedOriginsFromEnv(env));
  return new URL(proxied ? page! : request.url).origin;
}

/** The scopes signing in to a connection asks for when the request names none: its own, or the app's usual ones. */
export const signInScopes = (held: HeldSecret, defaults: string[]) =>
  held.kept?.authType === "oauth2" && held.kept.scopes.length > 0 ? held.kept.scopes : defaults;

/** Why a sign-in can't be saved under this name; the same limits as saving a connection. */
export const signInNameRefusal = (held: HeldSecret, ref: string, label?: string) =>
  (!held.kept && (ref.length === 0 || ref.length > 128)) || (label !== undefined && (label.length === 0 || label.length > 120))
    ? { error: { code: "VALIDATION_FAILED", message: "A connection's handle has 1 to 128 characters, and its label 1 to 120" } }
    : null;

/** A sign-in someone began: what the callback finds under its state. */
export interface ConnectionSignIn {
  orgId: string;
  project: string;
  app: string;
  ref: string;
  label: string;
  envScope: string;
  workspaceId: string;
  scopes: string[];
  redirectUri: string;
  /** The organization's OAuth client it began with; it is finished with no other (story 14.41). */
  clientId: string;
  /** The person who began it, and the only one who can finish it. */
  userId: string;
}

/** Begins a sign-in: keeps its state for ten minutes and answers where the person signs in. */
export async function beginConnectionSignIn(db: D1Like, authorizationUrl: string, held: HeldSecret, signIn: ConnectionSignIn) {
  const state = `st_${generateRandomBase64Url(24)}.${await signInBasis(held)}`;
  const codeVerifier = generateRandomBase64Url(32);
  const codeChallenge = await computePkceS256Challenge(codeVerifier);
  const nowMs = Date.now();
  const startedAt = new Date(nowMs).toISOString();
  await db
    .prepare(
      `INSERT INTO studio_oauth_states (
         state, org_id, project_id, app, ref, label, env_scope, workspace_id,
         code_verifier, code_challenge, scopes_json, redirect_uri, created_by, expires_at, created_at, client_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      state,
      signIn.orgId,
      signIn.project,
      signIn.app,
      signIn.ref,
      signIn.label,
      signIn.envScope,
      signIn.workspaceId,
      codeVerifier,
      codeChallenge,
      JSON.stringify(signIn.scopes),
      signIn.redirectUri,
      signIn.userId,
      new Date(nowMs + 10 * 60 * 1000).toISOString(),
      startedAt,
      signIn.clientId,
    )
    .run();

  const url = new URL(authorizationUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", signIn.clientId);
  // Google gives a refresh token only when asked, and again only with a new consent.
  if (signIn.app === "google") {
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
  }
  url.searchParams.set("redirect_uri", signIn.redirectUri);
  if (signIn.scopes.length > 0) url.searchParams.set("scope", signIn.scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { state, codeChallenge, authorizeUrl: url.toString(), startedAt };
}

/** The sign-in a state stands for, taken in the same step that ends it: a state works once. Null when there is none. */
export async function takeConnectionSignIn(db: D1Like, state: string, app: string) {
  const row = await db
    .prepare(
      `DELETE FROM studio_oauth_states WHERE state = ? AND app = ?
       RETURNING org_id, project_id, ref, label, env_scope, workspace_id, code_verifier, scopes_json, redirect_uri, created_by, expires_at, client_id`,
    )
    .bind(state, app)
    .first<{
      org_id: string;
      project_id: string;
      ref: string;
      label: string;
      env_scope: string;
      workspace_id: string;
      code_verifier: string;
      scopes_json: string;
      redirect_uri: string;
      created_by: string;
      expires_at: string;
      client_id: string | null;
    }>();
  if (!row) return null;
  let scopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scopes_json);
    if (Array.isArray(parsed)) scopes = parsed.map(String);
  } catch {
    // none recorded
  }
  const signIn: ConnectionSignIn = {
    orgId: row.org_id,
    project: row.project_id,
    app,
    ref: row.ref,
    label: row.label,
    envScope: row.env_scope,
    workspaceId: row.workspace_id,
    scopes,
    redirectUri: row.redirect_uri,
    clientId: row.client_id ?? "",
    userId: row.created_by,
  };
  return { ...signIn, codeVerifier: row.code_verifier, expired: !(Date.parse(row.expires_at) >= Date.now()) };
}

/**
 * The provider's answer to a code: its fields, or why there are none. Of a failed one only the standard error code goes on
 * (`invalid_grant`), never the text beside it.
 */
export async function exchangeSignInCode(
  fetcher: typeof fetch,
  tokenUrl: string,
  form: URLSearchParams,
): Promise<{ ok: true; tokens: Record<string, unknown> } | { ok: false; reason: string; clientRefused: boolean; providerCode?: string }> {
  let status = "";
  let body: unknown = null;
  let ok = false;
  try {
    const res = await fetcher(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      // The secret goes to the catalog's address and is never sent on to another.
      redirect: "manual",
    });
    status = ` with HTTP ${res.status}`;
    ok = res.ok;
    body = await res.json();
  } catch {
    // Not reached, or not JSON: answered below.
  }
  const named = (body as { error?: unknown } | null)?.error;
  // Some providers answer an error with HTTP 200.
  if (ok && typeof body === "object" && body !== null && !Array.isArray(body) && (typeof named !== "string" || named === "")) {
    return { ok: true, tokens: body as Record<string, unknown> };
  }
  // The standard's code for an unknown id or a wrong secret, and the names GitHub and Slack have for it.
  const clientRefused =
    typeof named === "string" && ["invalid_client", "incorrect_client_credentials", "invalid_client_id", "bad_client_secret"].includes(named);
  const providerCode = typeof named === "string" && /^[a-z_]{1,40}$/.test(named) ? named : undefined;
  return {
    ok: false,
    clientRefused,
    reason: `OAuth2 token exchange failed${status}${providerCode ? `: ${providerCode}` : ""}`,
    ...(providerCode ? { providerCode } : {}),
  };
}

export const OAUTH_APP_NOT_CONFIGURED = (appSlug: string) => ({
  error: { code: "OAUTH_APP_NOT_CONFIGURED", message: `Studio has no OAuth sign-in for "${appSlug}"` },
});
