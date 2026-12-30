import type { Context, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppMcpAuthenticator, D1Like, RequestContext } from "@tangebricks/sdk";
import { API_KEY_AUTHENTICATION, API_KEY_USER_PREFIX, isApiKeyRequest, isAppMcpSubrequest, rateLimit } from "@tangebricks/sdk";
import { ApiKeyService, scopesAllowMethod } from "./keys.ts";
import type { ApiKeyRecord, KeyCheck } from "./keys.ts";

export interface ApiKeyEnv {
  Bindings: { DB: D1Like };
  Variables: {
    user?: { uid: string; email?: string };
    workspace?: { id: string; role?: string; suspended?: boolean };
    ctx?: RequestContext;
    apiKey?: ApiKeyRecord;
    /** Set to "api-key" by this brick's identity step only (story 1.11). */
    authenticatedBy?: string;
    /** Story 2.6: the user id of the key's creator (`API_KEY_CREATOR_VAR`), for checks about the person behind a key. */
    apiKeyCreator?: string;
  };
}

/** Every error this brick answers has the shared shape `{ error: { code, message } }` (story 3.2). */
export function apiError(c: Context, status: ContentfulStatusCode, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return c.json({ error: { code, message }, ...extra }, status);
}

const invalidApiKey = (c: Context) => apiError(c, 401, "INVALID_API_KEY", "Invalid, expired, or revoked API key");

/** Story 14.32: the answer to a valid key whose creator does not meet the workspace's two-factor rule. */
const TWO_FACTOR_REQUIRED = {
  code: "API_KEY_CREATOR_TWO_FACTOR_REQUIRED",
  message: "This workspace requires two-factor sign-in, and the person who created this API key has not turned it on. The key works again once they do.",
} as const;

/** The limiter every request carrying a key header passes first, per client IP (bad keys never reach D1 unthrottled). */
export const API_KEY_AUTH_RATE_LIMIT = { bucket: "api-key-auth-ip", limit: 600, windowSeconds: 60, key: "ip" } as const;
const keyAuthLimiter = rateLimit({ ...API_KEY_AUTH_RATE_LIMIT });

type KeyHeader = { kind: "none" } | { kind: "key"; value: string } | { kind: "invalid" };

/**
 * The key a request presents: `Authorization: Bearer sk_live_…` or `X-API-Key: …`. Any `X-API-Key` header is a key
 * attempt. An `Authorization` header that is not a `Bearer sk_live_…` belongs to the session identity and is ignored.
 * Two different keys in one request are refused.
 */
function presentedKey(c: Context<ApiKeyEnv>): KeyHeader {
  const auth = c.req.header("Authorization");
  const fromAuth = auth && /^Bearer\s+sk_live_/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : undefined;
  const fromHeader = c.req.header("X-API-Key");
  if (fromHeader !== undefined) {
    const value = fromHeader.trim();
    if (fromAuth !== undefined && fromAuth !== value) return { kind: "invalid" };
    return value ? { kind: "key", value } : { kind: "invalid" };
  }
  return fromAuth !== undefined ? { kind: "key", value: fromAuth } : { kind: "none" };
}

/**
 * Rate-limits, then authenticates the presented key and sets the caller: the `authenticatedBy` marker, `user`
 * (`apikey:<keyId>`), the verified, frozen `ctx` for the key's workspace and role, `workspace`, and `apiKey` for
 * `requireScope`. Records the use without delaying the request. Returns the response to send instead of going on:
 * 429 when rate-limited, 401 `INVALID_API_KEY` for a bad key, 403 `API_KEY_CREATOR_TWO_FACTOR_REQUIRED` while the
 * workspace's two-factor rule stops it, 503 `API_KEY_AUTH_UNAVAILABLE` when the lookup fails, and
 * 403 `API_KEY_SCOPE` when a `read` key makes a request that is not GET, HEAD or OPTIONS.
 */
async function authenticateKey(c: Context<ApiKeyEnv>, presented: KeyHeader & { kind: "key" | "invalid" }): Promise<Response | undefined> {
  // Story 3.8: a tool call the app's MCP handler sends back into the app was counted once already, when the MCP request's
  // key was authenticated (apiKeyMcpAuthenticator); it is not counted again. Only that handler can mark a request.
  if (!isAppMcpSubrequest(c.req.raw)) {
    let passed = false;
    const limited = await keyAuthLimiter(c as never, async () => {
      passed = true;
    });
    if (!passed) {
      if (limited) {
        // The shared sdk limiter answers the flat shape `{ error: "…", code, retryAfter }`; this brick promises
        // the 2.0.0 shape `{ error: { code, message } }`, so rebuild the answer keeping its headers. A plain
        // record, not a Headers instance: Hono spreads the headers into an object, which drops a Headers.
        const headers: Record<string, string> = {};
        for (const name of ["retry-after", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset"]) {
          const value = limited.headers.get(name);
          if (value !== null) headers[name] = value;
        }
        return c.json({ error: { code: "RATE_LIMITED", message: "Too many requests" } }, 429, headers);
      }
      return apiError(c, 429, "RATE_LIMITED", "Too many requests");
    }
  }
  if (presented.kind === "invalid") return invalidApiKey(c);

  const service = new ApiKeyService(c.env.DB);
  let found: KeyCheck;
  try {
    found = await service.checkKey(presented.value);
  } catch (error) {
    console.error("api key authentication unavailable:", error);
    return apiError(c, 503, "API_KEY_AUTH_UNAVAILABLE", "API key authentication unavailable");
  }
  if (!found.ok) return found.reason === "invalid" ? invalidApiKey(c) : apiError(c, 403, TWO_FACTOR_REQUIRED.code, TWO_FACTOR_REQUIRED.message);
  const { key, workspaceSuspended } = found;

  const userId = `${API_KEY_USER_PREFIX}${key.id}`;
  c.set("authenticatedBy", API_KEY_AUTHENTICATION);
  c.set("user", { uid: userId });
  c.set("ctx", Object.freeze<RequestContext>({ userId, workspaceId: key.workspace_id, role: key.role }));
  c.set("workspace", { id: key.workspace_id, role: key.role, suspended: workspaceSuspended });
  c.set("apiKey", key);
  // authenticate() only answers a key whose creator is still a member, so created_by is set here.
  if (key.created_by) c.set("apiKeyCreator", key.created_by);

  const touched = service.touch(key.workspace_id, key.id).catch((error: unknown) => {
    console.error("api key last_used_at:", error);
    return false;
  });
  try {
    c.executionCtx.waitUntil(touched);
  } catch {
    // No execution context (plain fetch): the update still runs, unawaited.
  }

  if (!scopesAllowMethod(key.scopes, c.req.method)) {
    return apiError(c, 403, "API_KEY_SCOPE", "This API key may only read");
  }
  return undefined;
}

/**
 * The API-key identity step for an assembled app, mounted before the session identity on the workspace-guarded paths.
 * A request with no key passes through unchanged to the session identity. A request with a key is either authenticated
 * by it or refused; a bad key never falls through to the session. Runs once per request even when mounted on
 * overlapping paths.
 */
export const apiKeyIdentity: MiddlewareHandler<ApiKeyEnv> = async (c, next) => {
  if (isApiKeyRequest(c)) return await next();
  const presented = presentedKey(c);
  if (presented.kind === "none") return await next();
  const refused = await authenticateKey(c, presented);
  if (refused) return refused;
  return await next();
};

/**
 * Requires an API key on a route (for a standalone app without the identity step): 401 without one, otherwise the
 * same authentication as `apiKeyIdentity`.
 */
export const apiKeyMiddleware: MiddlewareHandler<ApiKeyEnv> = async (c, next) => {
  if (isApiKeyRequest(c)) return await next();
  const presented = presentedKey(c);
  if (presented.kind === "none") return apiError(c, 401, "INVALID_API_KEY", "Missing or invalid API key");
  const refused = await authenticateKey(c, presented);
  if (refused) return refused;
  return await next();
};

/**
 * Guards a route: requires that the authenticated API key possesses the requested scope or "*".
 */
export function requireScope(scope: string): MiddlewareHandler<ApiKeyEnv> {
  return async (c, next) => {
    const key = c.get("apiKey");
    if (!key) return apiError(c, 401, "UNAUTHORIZED", "Unauthorized");

    const hasScope = key.scopes.includes("*") || key.scopes.includes(scope);
    if (!hasScope) return apiError(c, 403, "API_KEY_SCOPE", "Insufficient API key permissions", { requiredScope: scope });

    await next();
  };
}

/**
 * Story 3.8: authenticates the bearer key of a request to the app's MCP endpoint (`/mcp`, sdk `createAppMcpHandler`).
 * The same checks as `apiKeyIdentity`: the per-IP key limiter first (429), then the key's hash, revocation, expiry and the
 * creator re-check (401 `INVALID_API_KEY`, or 403 while the two-factor rule stops it), 503 `API_KEY_AUTH_UNAVAILABLE` when the lookup fails. It only identifies the
 * key: each tool call is sent back into the app with the same header, where `apiKeyIdentity`, the workspace guard and
 * the route's own checks run as for any request. `allowsMethod` is the key's scope rule (`scopesAllowMethod`).
 */
export const apiKeyMcpAuthenticator: AppMcpAuthenticator = async (token, c) => {
  const ctx = c as unknown as Context<ApiKeyEnv>;
  let passed = false;
  const limited = await keyAuthLimiter(ctx as never, async () => {
    passed = true;
  });
  if (!passed) {
    const retry = Number(limited?.headers.get("retry-after") ?? 0);
    return { ok: false, status: 429, code: "RATE_LIMITED", message: "Too many requests", ...(retry > 0 ? { retryAfter: retry } : {}) };
  }
  let found: KeyCheck;
  try {
    found = await new ApiKeyService(ctx.env.DB).checkKey(token);
  } catch (error) {
    console.error("api key authentication unavailable:", error);
    return { ok: false, status: 503, code: "API_KEY_AUTH_UNAVAILABLE", message: "API key authentication unavailable" };
  }
  if (!found.ok && found.reason === "creator_two_factor") return { ok: false, status: 403, ...TWO_FACTOR_REQUIRED };
  if (!found.ok) return { ok: false, status: 401, code: "INVALID_API_KEY", message: "Invalid, expired, or revoked API key" };
  const { key } = found;
  return {
    ok: true,
    caller: {
      keyId: key.id,
      workspaceId: key.workspace_id,
      actorId: `${API_KEY_USER_PREFIX}${key.id}`,
      allowsMethod: (method: string) => scopesAllowMethod(key.scopes, method),
    },
  };
};
