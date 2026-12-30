import type { Context, MiddlewareHandler } from "hono";
import { API_KEY_AUTHENTICATION, API_KEY_USER_PREFIX, isApiKeyRequest, isAppMcpSubrequest } from "@tangebricks/sdk";
import type { AppMcpAuditRecorder, AppMcpAuthResult, AppMcpOAuth, ConnectedAppsEnder, RequestContext } from "@tangebricks/sdk";
import { oauthSecret } from "./crypto.ts";
import { recordEnding } from "./endings.ts";
import { ACCESS_TOKEN_PREFIX, authenticateAccessToken, endGrantsStatements, grantIdOf, touchGrant } from "./grants.ts";
import type { AccessResult } from "./grants.ts";
import { isSecureAddress, issuerOf, resourceOf } from "./http.ts";
import type { McpOAuthEnv } from "./http.ts";
import { ACCESS_LIMIT, UNKNOWN_ACCESS_LIMIT, addressOf, countRequest } from "./limits.ts";

export const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource/mcp";
export const MCP_OAUTH_SCOPES = ["read", "write"] as const;

const isSafe = (method: string) => ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());

const unavailable = { ok: false, status: 503, code: "MCP_OAUTH_UNAVAILABLE", message: "OAuth sign-in is not available" } as const;

async function check(c: Context<McpOAuthEnv>, token: string): Promise<AccessResult | { ok: false; status: 503; code: string; message: string }> {
  const secret = oauthSecret(c.env);
  if (!secret) return unavailable;
  try {
    return await authenticateAccessToken(c.env.DB, secret, token, resourceOf(c.req.raw), Date.now());
  } catch (error) {
    console.error("mcp-oauth: a token could not be checked:", error);
    return unavailable;
  }
}

/**
 * The metadata documents: where the authorization server is (RFC 9728) and what it offers (RFC 8414). Not over plain http,
 * except on this computer: a client would send its codes and tokens to the addresses named here.
 */
function metadata(request: Request): Response {
  if (!isSecureAddress(request))
    return Response.json(
      { error: "invalid_request", error_description: "Use this app's https address" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  const issuer = issuerOf(request);
  const document =
    new URL(request.url).pathname === PROTECTED_RESOURCE_PATH
      ? { resource: resourceOf(request), authorization_servers: [issuer], scopes_supported: MCP_OAUTH_SCOPES, bearer_methods_supported: ["header"] }
      : {
          issuer,
          authorization_endpoint: `${issuer}/api/mcp-oauth/authorize`,
          token_endpoint: `${issuer}/api/mcp-oauth/token`,
          registration_endpoint: `${issuer}/api/mcp-oauth/register`,
          revocation_endpoint: `${issuer}/api/mcp-oauth/revoke`,
          scopes_supported: MCP_OAUTH_SCOPES,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          revocation_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        };
  return Response.json(document, { headers: { "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" } });
}

/** OAuth sign-in for the app's `/mcp`: the assembler passes this to the MCP handler (`worker.mcpOAuth`). */
export const mcpOAuth: AppMcpOAuth & { metadata(request: Request): Response } = {
  handles: (token) => token.startsWith(ACCESS_TOKEN_PREFIX),
  metadata,
  challenge(request, reason) {
    const error = reason === "invalid" ? 'error="invalid_token", ' : reason === "insufficientScope" ? 'error="insufficient_scope", ' : "";
    return `Bearer realm="mcp", ${error}scope="read write", resource_metadata="${issuerOf(request)}${PROTECTED_RESOURCE_PATH}"`;
  },
  async authenticate(token, context, audit?: AppMcpAuditRecorder): Promise<AppMcpAuthResult> {
    const c = context as unknown as Context<McpOAuthEnv>;
    const secret = oauthSecret(c.env);
    if (!secret) return unavailable;
    // Every request is counted before any lookup: a token of this app by itself, anything else by its address.
    const genuine = (await grantIdOf(secret, "access", token)) !== null;
    const counted = genuine ? await countRequest(c.env, ACCESS_LIMIT, token) : await countRequest(c.env, UNKNOWN_ACCESS_LIMIT, addressOf(c.req.raw));
    if (!counted.ok && counted.status === 503) return unavailable;
    if (!counted.ok) return { ok: false, status: 429, code: "RATE_LIMITED", message: "Too many requests", retryAfter: counted.retryAfter };
    const found = await check(c, token);
    if (!found.ok) {
      if (audit && "ended" in found) await recordEnding(audit, c.env.DB, found.ended);
      return { ok: false, status: found.status, code: found.code, message: found.message };
    }
    const { grant } = found;
    const touched = touchGrant(c.env.DB, grant.id, Date.now()).catch((error: unknown) => console.error("mcp-oauth last_used_at:", error));
    try {
      c.executionCtx.waitUntil(touched);
    } catch {
      // No execution context: the update still runs, unawaited.
    }
    return {
      ok: true,
      caller: {
        keyId: grant.id,
        workspaceId: grant.workspace_id,
        actorId: `${API_KEY_USER_PREFIX}${grant.id}`,
        userId: grant.user_id,
        limitKey: `mcp-oauth:${grant.workspace_id}:${grant.user_id}`,
        allowsMethod: (method) => grant.scope === "read write" || isSafe(method),
      },
    };
  },
};

/**
 * The identity step for the calls the MCP handler makes into the app. The token is judged again, and the caller is then what
 * an API key is: bound to one workspace, never an owner, refused where only a person may act. On any request that the
 * handler did not make itself, a token of this brick is refused: it opens `/mcp` and nothing else.
 */
export const mcpOAuthIdentity: MiddlewareHandler<McpOAuthEnv> = async (c, next) => {
  const token = /^Bearer\s+(mcpat_\S*)\s*$/i.exec(c.req.header("Authorization") ?? "")?.[1];
  if (token === undefined || isApiKeyRequest(c)) return await next();
  if (!isAppMcpSubrequest(c.req.raw)) return c.json({ error: { code: "INVALID_TOKEN", message: "This token works at the app's MCP address only" } }, 401);
  const found = await check(c, token);
  if (!found.ok) return c.json({ error: { code: found.code, message: found.message } }, found.status);
  const { grant, role } = found;
  if (grant.scope !== "read write" && !isSafe(c.req.method))
    return c.json({ error: { code: "INSUFFICIENT_SCOPE", message: "This connection may only read" } }, 403);
  const userId = `${API_KEY_USER_PREFIX}${grant.id}`;
  c.set("authenticatedBy", API_KEY_AUTHENTICATION);
  c.set("user", { uid: userId });
  c.set("ctx", Object.freeze<RequestContext>({ userId, workspaceId: grant.workspace_id, role }));
  c.set("workspace", { id: grant.workspace_id, role, suspended: false });
  c.set("apiKeyCreator", grant.user_id);
  return await next();
};

/** The `connected-apps` capability: core-auth ends connections together with the sessions they were approved in. */
export const connectedAppsEnder: ConnectedAppsEnder = {
  allButStatements: (db, userId, exceptSessionId) => endGrantsStatements(db, userId, { allBut: exceptSessionId }),
  sessionStatements: (db, userId, sessionId) => endGrantsStatements(db, userId, { only: sessionId }),
};
