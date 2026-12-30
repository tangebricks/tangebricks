import type { Context, Hono } from "hono";
import { MAX_CLIENT_ID_CHARS, MAX_REDIRECT_URIS, cleanClientName, isAllowedRedirectUri, issueClient, readClient } from "./client.ts";
import { oauthSecret } from "./crypto.ts";
import { recordEnding } from "./endings.ts";
import { exchange, grantIdOf, revokeByToken } from "./grants.ts";
import { notConfigured, oauthError, readForm, readText, resourceOf, tooMany } from "./http.ts";
import type { McpOAuthEnv, McpOAuthRouteOptions } from "./http.ts";
import { EXCHANGE_LIMIT, REVOKE_LIMIT, UNKNOWN_LIMIT, addressOf, countRequest } from "./limits.ts";

const MAX_BODY = 8192;

/** Registration, the token endpoint and revocation: called by programs, with no cookie and no person. */
export function registerTokenRoutes(router: Hono<McpOAuthEnv>, options: McpOAuthRouteOptions): void {
  router.post("/mcp-oauth/register", async (c) => {
    const secret = oauthSecret(c.env);
    if (!secret) return notConfigured(c);
    const text = await readText(c, MAX_BODY);
    if (text === null) return oauthError(c, 413, "invalid_client_metadata", "The registration is too large");
    let body: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
      body = value as Record<string, unknown>;
    } catch {
      return oauthError(c, 400, "invalid_client_metadata", "The registration must be a JSON object");
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_REDIRECT_URIS || !uris.every(isAllowedRedirectUri))
      return oauthError(
        c,
        400,
        "invalid_redirect_uri",
        `redirect_uris: 1 to ${MAX_REDIRECT_URIS} addresses, each https, or http on 127.0.0.1, [::1] or localhost`,
      );
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== "none")
      return oauthError(c, 400, "invalid_client_metadata", "Only public clients are supported: token_endpoint_auth_method none");
    const client = await issueClient(secret, cleanClientName(body.client_name), uris, Date.now());
    if (client.id.length > MAX_CLIENT_ID_CHARS) return oauthError(c, 400, "invalid_client_metadata", "The name and addresses are too long");
    return c.json(
      {
        client_id: client.id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
      { "cache-control": "no-store" },
    );
  });

  /**
   * The form, its client and the connection its code or token belongs to. A request without all of these is counted by its
   * address and refused here, before any lookup. One with a genuine code or token that belongs to no connection of its client
   * is counted by its address too, once that is known. A client secret or an Authorization header is never read.
   */
  const refuseUnknown = async (c: Context<McpOAuthEnv>, answer: () => Response) => {
    const counted = await countRequest(c.env, UNKNOWN_LIMIT, addressOf(c.req.raw));
    return counted.ok ? answer() : tooMany(c, counted);
  };
  const clientForm = async (c: Context<McpOAuthEnv>): Promise<{ secret: string; form: Record<string, string>; clientId: string } | Response> => {
    const secret = oauthSecret(c.env);
    if (!secret) return notConfigured(c);
    const form = await readForm(c, MAX_BODY);
    if (!form) return refuseUnknown(c, () => oauthError(c, 400, "invalid_request", "Send each parameter once, as application/x-www-form-urlencoded"));
    const client = await readClient(secret, form.client_id);
    if (!client) return refuseUnknown(c, () => oauthError(c, 401, "invalid_client", "Unknown client: register again"));
    return { secret, form, clientId: client.id };
  };

  router.post("/mcp-oauth/token", async (c) => {
    const read = await clientForm(c);
    if (read instanceof Response) return read;
    const { secret, form, clientId } = read;
    const kind = form.grant_type === "authorization_code" ? "code" : form.grant_type === "refresh_token" ? "refresh" : null;
    if (!kind) return refuseUnknown(c, () => oauthError(c, 400, "unsupported_grant_type", "Only authorization_code and refresh_token are supported"));
    const value = kind === "code" ? form.code : form.refresh_token;
    if (!value || (kind === "code" && form.code_verifier === undefined))
      return refuseUnknown(c, () =>
        oauthError(c, 400, "invalid_request", kind === "code" ? "code and code_verifier are required" : "refresh_token is required"),
      );
    const id = await grantIdOf(secret, kind, value);
    if (!id) return refuseUnknown(c, () => oauthError(c, 400, "invalid_grant", "This code or token is not valid: connect the app again"));
    const counted = await countRequest(c.env, EXCHANGE_LIMIT, `${kind}:${id}:${clientId}`);
    if (!counted.ok) return tooMany(c, counted);

    const resource = resourceOf(c.req.raw);
    if (form.resource !== undefined && form.resource !== resource)
      return refuseUnknown(c, () => oauthError(c, 400, "invalid_target", "A token of this app is for its own MCP address only"));
    let input: Parameters<typeof exchange>[2];
    if (kind === "code") {
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier!))
        return refuseUnknown(c, () => oauthError(c, 400, "invalid_request", "code_verifier must be 43 to 128 unreserved characters"));
      input = {
        kind,
        value,
        clientId,
        verifier: form.code_verifier!,
        ...(form.redirect_uri !== undefined ? { redirectUri: form.redirect_uri } : {}),
      };
    } else input = { kind, value, clientId, ...(form.scope !== undefined ? { scope: form.scope } : {}) };
    const result = await exchange(c.env.DB, secret, input, resource, Date.now());
    if (!result.ok) {
      await recordEnding(options.audit, c.env.DB, result.ended);
      const answer = () => oauthError(c, 400, result.error, result.description);
      return result.unknown ? refuseUnknown(c, answer) : answer();
    }
    const { accessToken, refreshToken, expiresIn, scope } = result.tokens;
    return c.json({ access_token: accessToken, token_type: "Bearer", expires_in: expiresIn, refresh_token: refreshToken, scope }, 200, {
      "cache-control": "no-store",
      pragma: "no-cache",
    });
  });

  // RFC 7009: the answer is the same whether or not there was anything to end.
  router.post("/mcp-oauth/revoke", async (c) => {
    const read = await clientForm(c);
    if (read instanceof Response) return read;
    const { secret, form, clientId } = read;
    const { token } = form;
    if (!token) return refuseUnknown(c, () => oauthError(c, 400, "invalid_request", "token is required"));
    const done = () => c.body(null, 200, { "cache-control": "no-store" });
    for (const kind of ["refresh", "access"] as const) {
      const id = await grantIdOf(secret, kind, token);
      if (!id) continue;
      const counted = await countRequest(c.env, REVOKE_LIMIT, `${token}:${clientId}`);
      if (!counted.ok) return tooMany(c, counted);
      const ended = await revokeByToken(c.env.DB, kind, id, token, clientId);
      await recordEnding(options.audit, c.env.DB, ended);
      return ended ? done() : refuseUnknown(c, done);
    }
    return refuseUnknown(c, done);
  });
}
