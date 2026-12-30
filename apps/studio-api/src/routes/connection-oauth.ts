// Issue #218: the OAuth sign-in of a project's connections, moved from index.ts.
import { Hono } from "hono";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import {
  OAUTH_APP_NOT_CONFIGURED,
  beginConnectionSignIn,
  exchangeSignInCode,
  getIntegrationOAuthConfig,
  signInNameRefusal,
  signInScopes,
  studioOAuthCallbackUrl,
  takeConnectionSignIn,
} from "../connection-oauth.ts";
import { connectionSignInPage, opensAPage } from "../connection-sign-in-page.ts";
import { resolveConnectionRequests } from "../connection-requests.ts";
import { livePaymentRefusal } from "../live-payment-check.ts";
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
import { OAUTH_CLIENT_CHANGED, OAUTH_CLIENT_MISSING, OAUTH_CLIENT_UNREADABLE, oauthClientId, openOAuthClient } from "../oauth-clients.ts";
import { ensureConnectionsTable } from "@tangebricks/runtime";

/** A longer lifetime than a hundred years is no lifetime; the usual hour is taken instead. */
const MAX_EXPIRES_IN_SEC = 100 * 365 * 24 * 3600;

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
    const clientId = await oauthClientId(db, authz.orgId, appSlug);
    if (!clientId) return c.json(OAUTH_CLIENT_MISSING(appSlug, studioOAuthCallbackUrl(c.req.raw, c.env, appSlug)), 409);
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
      : signInScopes(held, oauthCfg.defaultScopes);
    const refusal = signInRefusal(held, rawRef);
    if (refusal) return c.json({ error: refusal.error }, refusal.status);
    const label =
      c.req.query("label") ??
      (typeof rawBody.label === "string" && rawBody.label.trim() ? rawBody.label.trim() : (kept?.label ?? `${appSlug} OAuth2 Connection`));
    const unnamed = signInNameRefusal(held, rawRef, label === kept?.label ? undefined : label);
    if (unnamed) return c.json(unnamed, 422);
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
    const redirectUri = studioOAuthCallbackUrl(c.req.raw, c.env, appSlug);
    const requestedRedirect = c.req.query("redirectUri") ?? (typeof rawBody.redirectUri === "string" ? rawBody.redirectUri.trim() : "");
    if (requestedRedirect && requestedRedirect !== redirectUri) {
      return c.json({ error: { code: "OAUTH_REDIRECT_URI_INVALID", message: "The OAuth redirect must be Studio's own callback URL" } }, 400);
    }

    const { state, codeChallenge, authorizeUrl, startedAt } = await beginConnectionSignIn(db, oauthCfg.authorizationUrl, held, {
      orgId: authz.orgId,
      project,
      app: appSlug,
      ref: rawRef,
      label,
      envScope,
      workspaceId,
      scopes,
      redirectUri,
      clientId,
      userId: resolved.caller.userId,
    });

    // Straight to the provider only from Studio's own page: a link on another site, or in a message, never starts a sign-in
    // the person did not ask for. It gets the address as an answer instead.
    if (c.req.query("redirect") === "true" && (c.req.header("sec-fetch-site") ?? "same-origin") === "same-origin") {
      return c.redirect(authorizeUrl, 302);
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
        authorizeUrl,
        authorizationUrl: authorizeUrl,
        redirectUri,
        scopes,
        // The server's time when this sign-in began: a connection counts as signed in again only once its
        // authorizedAt is later than this.
        serverTime: startedAt,
      },
      200,
    );
  };

  router.get("/api/connections/oauth/:app/start", handleOAuthStart);
  router.post("/api/projects/:project/connections/oauth/:app/start", handleOAuthStart);

  /** Ends a sign-in for the person who began it. The answer never repeats the state or the code. */
  const finishSignIn = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>, appSlug: string): Promise<Response> => {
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

    // Story 14.40: the state ends here, however the sign-in goes on.
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    const signIn = await takeConnectionSignIn(db, stateParam, appSlug);
    if (!signIn) {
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
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const { caller } = resolved;
    const refuse = async (error: { code: string; message: string }, status: 403 | 404 | 409) => {
      await recordStudioAuditLog(db, {
        request: c.req.raw,
        orgId: signIn.orgId,
        projectId: signIn.project,
        actorType: caller.author.type,
        actorId: caller.author.id,
        action: "connection.oauth_connected",
        status: "forbidden",
        details: { code: error.code, ref: signIn.ref, app: appSlug },
      });
      return c.json({ error }, status);
    };
    if (caller.kind === "mcp_token" || caller.author.type === "agent") {
      return refuse({ code: "FORBIDDEN_AGENT_SECRET_ACCESS", message: "MCP agents are forbidden from invoking OAuth2 callbacks." }, 403);
    }
    if (caller.userId !== signIn.userId) {
      return refuse({ code: "OAUTH_OTHER_PERSON", message: "Only the person who began this sign-in can finish it. Nothing was connected." }, 403);
    }
    if (signIn.expired) {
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
    /** Refuses the person who may not change this project's connections now, or whose project went to another organization. */
    const refusedNow = async () => {
      const authz = await authorizeProjectAccess(db, caller, signIn.project, "mutate");
      if (!authz.ok) return refuse(authz.error, authz.status === 404 ? 404 : 403);
      return authz.orgId === signIn.orgId ? null : c.json(changedMeanwhile(signIn.ref), 409);
    };
    const refused = await refusedNow();
    if (refused) return refused;

    // Story 14.27: the connection must still be what this sign-in started from (see signInBasis).
    const held = await readHeldSecret(db, signIn.project, signIn.ref);
    if (stateParam.split(".")[1] !== (await signInBasis(held))) return c.json(changedMeanwhile(signIn.ref), 409);

    const oauthCfg = getIntegrationOAuthConfig(appSlug);
    if (!oauthCfg) return c.json(OAUTH_APP_NOT_CONFIGURED(appSlug), 400);
    let client: Awaited<ReturnType<typeof openOAuthClient>>;
    try {
      client = await openOAuthClient(c.env, signIn.orgId, appSlug, signIn.clientId);
    } catch (error) {
      return c.json({ error: { code: OAUTH_CLIENT_UNREADABLE, message: error instanceof Error ? error.message : OAUTH_CLIENT_UNREADABLE } }, 409);
    }
    if (!client) return c.json(OAUTH_CLIENT_CHANGED(appSlug), 409);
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
      form.set("redirect_uri", signIn.redirectUri);
      form.set("code_verifier", signIn.codeVerifier);
      form.set("client_id", client.clientId);
      form.set("client_secret", client.clientSecret);
      const exchanged = await exchangeSignInCode(oauthFetcher, client.tokenUrl, form);
      if (!exchanged.ok)
        return c.json(
          {
            error: {
              code: exchanged.clientRefused ? "OAUTH_CLIENT_REFUSED" : "OAUTH_TOKEN_EXCHANGE_FAILED",
              message: exchanged.reason,
              ...(exchanged.providerCode ? { providerCode: exchanged.providerCode } : {}),
            },
          },
          400,
        );
      tokenPayload = exchanged.tokens;
    }

    const accessToken =
      typeof tokenPayload.access_token === "string" ? tokenPayload.access_token : typeof tokenPayload.accessToken === "string" ? tokenPayload.accessToken : "";
    const refreshToken =
      typeof tokenPayload.refresh_token === "string"
        ? tokenPayload.refresh_token
        : typeof tokenPayload.refreshToken === "string"
          ? tokenPayload.refreshToken
          : undefined;
    // A provider that names no lifetime and gives nothing to renew with gives a token that lasts until it is revoked.
    const lasts = tokenPayload.expires_in === undefined && !refreshToken;
    const expiresInSec =
      typeof tokenPayload.expires_in === "number" && tokenPayload.expires_in >= 0 && tokenPayload.expires_in <= MAX_EXPIRES_IN_SEC
        ? tokenPayload.expires_in
        : 3600;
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

    let { scopes } = signIn;
    if (typeof tokenPayload.scope === "string" && tokenPayload.scope.trim()) {
      scopes = tokenPayload.scope
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = lasts ? null : new Date(nowMs + expiresInSec * 1000).toISOString();
    const write: SecretWrite = {
      ref: signIn.ref,
      app: appSlug,
      authType: "oauth2",
      label: signIn.label,
      envScope: signIn.envScope,
      workspaceId: signIn.workspaceId,
      scopes,
      credentials: { accessToken, ...(refreshToken ? { refreshToken } : {}), tokenType, expiresAt: expiresAtIso, scopes, oauthClientId: client.clientId },
      expiresAt: expiresAtIso,
      authorizedAt: nowIso,
      vault: null,
    };
    const live = await livePaymentRefusal(db, signIn.project, write);
    if (live) return c.json(live, 403);
    // The provider took its time: the person may have lost the role meanwhile.
    const refusedAfter = await refusedNow();
    if (refusedAfter) return refusedAfter;
    if ((await oauthClientId(db, signIn.orgId, appSlug)) !== client.clientId) return c.json(OAUTH_CLIENT_CHANGED(appSlug), 409);
    const saved = await writeSecret({
      env: c.env,
      project: signIn.project,
      orgId: signIn.orgId,
      userId: caller.userId,
      held,
      write,
      nowIso,
    });
    if (!saved.ok) return c.json(changedMeanwhile(signIn.ref), 409);
    const connId = `conn_${signIn.project}_${signIn.ref}`;

    await resolveConnectionRequests(db, signIn.project, [appSlug], nowIso);

    await recordStudioAuditLog(db, {
      request: c.req.raw,
      orgId: signIn.orgId,
      projectId: signIn.project,
      actorType: "human",
      actorId: caller.userId,
      action: "connection.oauth_connected",
      status: "succeeded",
      details: {
        ref: signIn.ref,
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
          ref: signIn.ref,
          project: signIn.project,
          app: appSlug,
          authType: "oauth2",
          label: signIn.label,
          envScope: signIn.envScope,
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

  const handleOAuthCallback = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const appSlug = (c.req.param("app") ?? "").trim().toLowerCase();
    const answer = await finishSignIn(c, appSlug);
    const res = opensAPage(c.req.raw) ? await connectionSignInPage(appSlug, answer) : answer;
    // The address holds the state and the code: neither is kept or passed on by the browser.
    res.headers.set("cache-control", "no-store");
    res.headers.set("referrer-policy", "no-referrer");
    return res;
  };

  router.get("/api/connections/oauth/:app/callback", handleOAuthCallback);
  router.post("/api/connections/oauth/:app/callback", handleOAuthCallback);

  return router;
}
