// Issue #218: the OAuth sign-in of a project's connections, moved from index.ts.
import { Hono } from "hono";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import {
  OAUTH_APP_NOT_CONFIGURED,
  computePkceS256Challenge,
  generateRandomBase64Url,
  getIntegrationOAuthConfig,
  studioOAuthCallbackUrl,
} from "../connection-oauth.ts";
import { isTestOrDevelopmentEnvironment } from "../test-environment.ts";
import { resolveConnectionWorkspace } from "../project-workspace.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { resolveProjectDataStore } from "../project-data-store.ts";
import type { ProjectDataSchemas } from "../project-data-store.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { SecretScopeSchema } from "../secret-scope.ts";
import { auditOfWrite, changedMeanwhile, readHeldSecret, signInBasis, signInRefusal, writeSecret } from "../secret-writes.ts";
import type { SecretWrite } from "../secret-writes.ts";
import { ensureConnectionsTable } from "@tangebricks/runtime";

export interface ConnectionOAuthRoutesOptions {
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
}

/** The OAuth sign-in of a project's connection: start, and the provider's callback. */
export function createConnectionOAuthRoutes({ dataSchemas }: ConnectionOAuthRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  // --- Case A Connections Center (OAuth2 PKCE S256, API Key, Bearer, Webhook Secret) Routes (AD-S17) ---

  const handleOAuthStart = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const isAgentCaller =
      resolved.caller.kind === "mcp_token" ||
      resolved.caller.author.type === "agent" ||
      Boolean(c.req.header("x-mcp-client-name")) ||
      Boolean(c.req.header("x-mcp-client-id"));
    if (isAgentCaller) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agents are forbidden from initiating OAuth2 flows directly. Use request_connection to ask the user to authorize in Studio.",
          },
        },
        403,
      );
    }

    let rawBody: Record<string, unknown> = {};
    if (c.req.method === "POST") {
      try {
        const parsed = await c.req.json();
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          rawBody = parsed as Record<string, unknown>;
        }
      } catch {
        rawBody = {};
      }
    }

    const appSlug = (c.req.param("app") ?? "").trim().toLowerCase();
    const project = (c.req.param("project") ?? c.req.query("project") ?? (typeof rawBody.project === "string" ? rawBody.project : "default")).trim();
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "mutate",
      (typeof rawBody.orgId === "string" ? rawBody.orgId : undefined) ?? c.req.query("orgId") ?? c.req.header("x-org-id"),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const oauthCfg = getIntegrationOAuthConfig(appSlug);
    if (!oauthCfg) return c.json(OAUTH_APP_NOT_CONFIGURED(appSlug), 400);
    const rawRef =
      c.req.query("ref") ?? (typeof rawBody.ref === "string" && rawBody.ref.trim() ? rawBody.ref.trim() : `sec_${appSlug.replace(/[^a-z0-9_]/g, "_")}_oauth`);
    // Story 14.27: signing in again keeps the connection's label, environment and workspace unless the request names them.
    await ensureConnectionsTable(db);
    const held = await readHeldSecret(db, project, rawRef);
    const { kept } = held;
    const requestedScopesRaw = c.req.query("scopes") ?? (Array.isArray(rawBody.scopes) ? (rawBody.scopes as string[]).join(",") : undefined);
    const scopes = requestedScopesRaw
      ? requestedScopesRaw
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : kept?.authType === "oauth2" && kept.scopes.length > 0
        ? kept.scopes
        : oauthCfg.defaultScopes;
    const refusal = signInRefusal(held, rawRef);
    if (refusal) return c.json({ error: refusal.error }, refusal.status);
    const label =
      c.req.query("label") ??
      (typeof rawBody.label === "string" && rawBody.label.trim() ? rawBody.label.trim() : (kept?.label ?? `${appSlug} OAuth2 Connection`));
    const namedScope =
      c.req.query("env") ?? (typeof rawBody.envScope === "string" && rawBody.envScope.trim() ? rawBody.envScope.trim() : (kept?.envScope ?? "preview"));
    const parsedScope = SecretScopeSchema.safeParse(namedScope);
    // A scope kept from before scopes were checked is not the request's mistake.
    if (!parsedScope.success && namedScope !== kept?.envScope) {
      return c.json({ error: { code: "VALIDATION_FAILED", message: parsedScope.error.issues[0]!.message } }, 422);
    }
    const envScope = parsedScope.data ?? namedScope;
    // Story 1.17: trimmed; `default` (the project-shared bucket) or one of the project's own preview workspaces.
    const connectionWorkspace = await resolveConnectionWorkspace({
      studioDb: db,
      projectDataDbs: [(await resolveProjectDataStore(c.env, db, project, authz.orgId, "preview", dataSchemas))?.d1 ?? null],
      project,
      requested: c.req.query("workspaceId") ?? rawBody.workspaceId,
    });
    if (!connectionWorkspace.ok) return connectionWorkspace.response;
    const namesWorkspace = Boolean(c.req.query("workspaceId") ?? rawBody.workspaceId);
    const workspaceId = namesWorkspace ? connectionWorkspace.workspaceId : (kept?.workspaceId ?? "default");

    // The provider sends the code only to Studio's own callback: a caller-supplied redirect elsewhere is refused.
    const redirectUri = studioOAuthCallbackUrl(c.req.url, appSlug);
    const requestedRedirect = c.req.query("redirectUri") ?? (typeof rawBody.redirectUri === "string" ? rawBody.redirectUri.trim() : "");
    if (requestedRedirect && requestedRedirect !== redirectUri) {
      return c.json({ error: { code: "OAUTH_REDIRECT_URI_INVALID", message: "The OAuth redirect must be Studio's own callback URL" } }, 400);
    }

    const state = `st_${generateRandomBase64Url(24)}.${await signInBasis(held)}`;
    const codeVerifier = generateRandomBase64Url(32);
    const codeChallenge = await computePkceS256Challenge(codeVerifier);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + 10 * 60 * 1000).toISOString();

    await db
      .prepare(
        `INSERT INTO studio_oauth_states (
           state, org_id, project_id, app, ref, label, env_scope, workspace_id,
           code_verifier, code_challenge, scopes_json, redirect_uri, created_by, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        state,
        authz.orgId,
        project,
        appSlug,
        rawRef,
        label,
        envScope,
        workspaceId,
        codeVerifier,
        codeChallenge,
        JSON.stringify(scopes),
        redirectUri,
        resolved.caller.userId,
        expiresAtIso,
        nowIso,
      )
      .run();

    const authUrl = new URL(oauthCfg.authorizationUrl);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", `px_studio_${appSlug}`);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    if (scopes.length > 0) {
      authUrl.searchParams.set("scope", scopes.join(" "));
    }
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    if (c.req.query("redirect") === "true") {
      return c.redirect(authUrl.toString(), 302);
    }

    return c.json(
      {
        ok: true,
        app: appSlug,
        project,
        ref: rawRef,
        connectionRef: rawRef,
        state,
        codeChallenge,
        codeChallengeMethod: "S256",
        authorizeUrl: authUrl.toString(),
        authorizationUrl: authUrl.toString(),
        redirectUri,
        scopes,
        // The server's time when this sign-in began: a connection counts as signed in again only once its
        // authorizedAt is later than this.
        serverTime: nowIso,
      },
      200,
    );
  };

  router.get("/api/connections/oauth/:app/start", handleOAuthStart);
  router.post("/api/projects/:project/connections/oauth/:app/start", handleOAuthStart);

  const handleOAuthCallback = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const isAgentCaller = Boolean(c.req.header("x-mcp-client-name")) || Boolean(c.req.header("x-mcp-client-id"));
    if (isAgentCaller) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agents are forbidden from invoking OAuth2 callbacks.",
          },
        },
        403,
      );
    }

    let rawBody: Record<string, unknown> = {};
    if (c.req.method === "POST") {
      try {
        const parsed = await c.req.json();
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          rawBody = parsed as Record<string, unknown>;
        }
      } catch {
        rawBody = {};
      }
    }

    const appSlug = (c.req.param("app") ?? "").trim().toLowerCase();
    const stateParam = (c.req.query("state") ?? (typeof rawBody.state === "string" ? rawBody.state : "")).trim();
    const codeParam = (c.req.query("code") ?? (typeof rawBody.code === "string" ? rawBody.code : "")).trim();

    if (!stateParam || !codeParam) {
      return c.json(
        {
          error: {
            code: "OAUTH_STATE_MISMATCH",
            message: "Missing required OAuth2 code or CSRF state parameter",
          },
        },
        400,
      );
    }

    const stateRow = await db
      .prepare(
        `SELECT state, org_id, project_id, app, ref, label, env_scope, workspace_id,
                code_verifier, code_challenge, scopes_json, redirect_uri, created_by, expires_at
         FROM studio_oauth_states
         WHERE state = ?
         LIMIT 1`,
      )
      .bind(stateParam)
      .first<{
        state: string;
        org_id: string;
        project_id: string;
        app: string;
        ref: string;
        label: string;
        env_scope: string;
        workspace_id: string;
        code_verifier: string;
        code_challenge: string;
        scopes_json: string;
        redirect_uri: string;
        created_by: string;
        expires_at: string;
      }>();

    if (!stateRow || stateRow.app !== appSlug) {
      return c.json(
        {
          error: {
            code: "OAUTH_STATE_MISMATCH",
            message: "Invalid or mismatched OAuth2 CSRF state parameter",
          },
        },
        400,
      );
    }

    // Consume single-use state immediately
    await db.prepare("DELETE FROM studio_oauth_states WHERE state = ?").bind(stateParam).run();

    const expMs = Date.parse(stateRow.expires_at);
    if (Number.isFinite(expMs) && expMs < Date.now()) {
      return c.json(
        {
          error: {
            code: "OAUTH_STATE_EXPIRED",
            message: "OAuth2 CSRF state parameter has expired",
          },
        },
        400,
      );
    }

    // Story 14.27: the connection must still be what this sign-in started from (see signInBasis).
    const held = await readHeldSecret(db, stateRow.project_id, stateRow.ref);
    if (stateRow.state.split(".")[1] !== (await signInBasis(held))) return c.json(changedMeanwhile(stateRow.ref), 409);

    const oauthCfg = getIntegrationOAuthConfig(appSlug);
    if (!oauthCfg) return c.json(OAUTH_APP_NOT_CONFIGURED(appSlug), 400);
    const oauthFetcher = c.env.__OAUTH_FETCHER ?? globalThis.fetch;

    // The local fixture code (no provider call) is honoured only where PX_ENVIRONMENT is "test" or "development".
    const isLocalFixtureCode = codeParam.startsWith("studio_local_code_");
    if (isLocalFixtureCode && !c.env.__OAUTH_FETCHER && !isTestOrDevelopmentEnvironment(c.env.PX_ENVIRONMENT)) {
      return c.json({ error: { code: "OAUTH_LOCAL_CODE_REFUSED", message: "This sign-in code is accepted only in a test or development Studio" } }, 400);
    }

    let tokenPayload: Record<string, unknown>;
    if (!c.env.__OAUTH_FETCHER && isLocalFixtureCode) {
      tokenPayload = {
        access_token: `oauth_tok_${appSlug}_${codeParam.slice("studio_local_code_".length)}`,
        refresh_token: `oauth_ref_${appSlug}_${codeParam.slice("studio_local_code_".length)}`,
        expires_in: 3600,
        token_type: "Bearer",
      };
    } else {
      const form = new URLSearchParams();
      form.set("grant_type", "authorization_code");
      form.set("code", codeParam);
      form.set("redirect_uri", stateRow.redirect_uri);
      form.set("code_verifier", stateRow.code_verifier);
      form.set("client_id", `px_studio_${appSlug}`);

      const tokenRes = await oauthFetcher(oauthCfg.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
      });

      if (!tokenRes.ok) {
        const errBody = await tokenRes.text().catch(() => "");
        return c.json(
          {
            error: {
              code: "OAUTH_TOKEN_EXCHANGE_FAILED",
              message: `OAuth2 token exchange failed with HTTP ${tokenRes.status}`,
              details: errBody.slice(0, 200),
            },
          },
          400,
        );
      }
      tokenPayload = (await tokenRes.json()) as Record<string, unknown>;
    }

    const accessToken =
      typeof tokenPayload.access_token === "string" ? tokenPayload.access_token : typeof tokenPayload.accessToken === "string" ? tokenPayload.accessToken : "";
    const refreshToken =
      typeof tokenPayload.refresh_token === "string"
        ? tokenPayload.refresh_token
        : typeof tokenPayload.refreshToken === "string"
          ? tokenPayload.refreshToken
          : undefined;
    const expiresInSec = typeof tokenPayload.expires_in === "number" && Number.isFinite(tokenPayload.expires_in) ? tokenPayload.expires_in : 3600;
    const tokenType = typeof tokenPayload.token_type === "string" ? tokenPayload.token_type : "Bearer";

    if (!accessToken) {
      return c.json(
        {
          error: {
            code: "OAUTH_TOKEN_MISSING",
            message: "OAuth2 token response did not include an access_token",
          },
        },
        400,
      );
    }

    let scopes: string[] = [];
    try {
      const parsed = JSON.parse(stateRow.scopes_json);
      if (Array.isArray(parsed)) scopes = parsed.map(String);
    } catch {
      scopes = [];
    }
    if (typeof tokenPayload.scope === "string" && tokenPayload.scope.trim()) {
      scopes = tokenPayload.scope
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + expiresInSec * 1000).toISOString();
    const write: SecretWrite = {
      ref: stateRow.ref,
      app: appSlug,
      authType: "oauth2",
      label: stateRow.label,
      envScope: stateRow.env_scope,
      workspaceId: stateRow.workspace_id,
      scopes,
      credentials: { accessToken, ...(refreshToken ? { refreshToken } : {}), tokenType, expiresAt: expiresAtIso, scopes },
      expiresAt: expiresAtIso,
      authorizedAt: nowIso,
      vault: null,
    };
    const saved = await writeSecret({
      env: c.env,
      project: stateRow.project_id,
      orgId: stateRow.org_id,
      userId: stateRow.created_by,
      held,
      write,
      nowIso,
    });
    if (!saved.ok) return c.json(changedMeanwhile(stateRow.ref), 409);
    const connId = `conn_${stateRow.project_id}_${stateRow.ref}`;

    await db
      .prepare(
        "UPDATE studio_connection_requests SET status = 'connected', resolved_at = ? WHERE project_id = ? AND app = ? AND status = 'pending_user_consent'",
      )
      .bind(nowIso, stateRow.project_id, appSlug)
      .run();

    await recordStudioAuditLog(db, {
      request: c.req.raw,
      orgId: stateRow.org_id,
      projectId: stateRow.project_id,
      actorType: "human",
      actorId: stateRow.created_by,
      action: "connection.oauth_connected",
      status: "succeeded",
      details: {
        ref: stateRow.ref,
        app: appSlug,
        authType: "oauth2",
        scopes,
        expiresAt: expiresAtIso,
        keyHint: saved.keyHint,
        ...auditOfWrite(held, write),
      },
    });

    return c.json(
      {
        ok: true,
        connection: {
          id: connId,
          ref: stateRow.ref,
          project: stateRow.project_id,
          app: appSlug,
          authType: "oauth2",
          label: stateRow.label,
          envScope: stateRow.env_scope,
          scopes,
          status: "connected",
          expiresAt: expiresAtIso,
          lastCheckedAt: nowIso,
          keyHint: saved.keyHint,
          updatedAt: nowIso,
          authorizedAt: nowIso,
        },
      },
      200,
    );
  };

  router.get("/api/connections/oauth/:app/callback", handleOAuthCallback);
  router.post("/api/connections/oauth/:app/callback", handleOAuthCallback);

  return router;
}
