import type { Context, Hono } from "hono";
import { MAX_CLIENT_ID_CHARS, MAX_REDIRECT_URIS, cleanClientName, isAllowedRedirectUri, issueClient, readClient } from "./client.ts";
import { oauthSecret } from "./crypto.ts";
import { exchange, revokeByToken } from "./grants.ts";
import { notConfigured, oauthError, readForm, readText, resourceOf } from "./http.ts";
import type { McpOAuthEnv } from "./http.ts";

const MAX_BODY = 8192;

/** Registration, the token endpoint and revocation: called by programs, with no cookie and no person. */
export function registerTokenRoutes(router: Hono<McpOAuthEnv>): void {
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

  /** The form and its client, or the refusal. A client secret or an Authorization header is never read. */
  const clientForm = async (c: Context<McpOAuthEnv>): Promise<{ secret: string; form: Record<string, string>; clientId: string } | Response> => {
    const secret = oauthSecret(c.env);
    if (!secret) return notConfigured(c);
    const form = await readForm(c, MAX_BODY);
    if (!form) return oauthError(c, 400, "invalid_request", "Send each parameter once, as application/x-www-form-urlencoded");
    const client = await readClient(secret, form.client_id);
    if (!client) return oauthError(c, 401, "invalid_client", "Unknown client: register again");
    return { secret, form, clientId: client.id };
  };

  router.post("/mcp-oauth/token", async (c) => {
    const read = await clientForm(c);
    if (read instanceof Response) return read;
    const { secret, form, clientId } = read;
    const resource = resourceOf(c.req.raw);
    if (form.resource !== undefined && form.resource !== resource)
      return oauthError(c, 400, "invalid_target", "A token of this app is for its own MCP address only");
    let input: Parameters<typeof exchange>[2];
    if (form.grant_type === "authorization_code") {
      if (!form.code || form.code_verifier === undefined) return oauthError(c, 400, "invalid_request", "code and code_verifier are required");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier))
        return oauthError(c, 400, "invalid_request", "code_verifier must be 43 to 128 unreserved characters");
      input = {
        kind: "code",
        value: form.code,
        clientId,
        verifier: form.code_verifier,
        ...(form.redirect_uri !== undefined ? { redirectUri: form.redirect_uri } : {}),
      };
    } else if (form.grant_type === "refresh_token") {
      if (!form.refresh_token) return oauthError(c, 400, "invalid_request", "refresh_token is required");
      input = { kind: "refresh", value: form.refresh_token, clientId, ...(form.scope !== undefined ? { scope: form.scope } : {}) };
    } else return oauthError(c, 400, "unsupported_grant_type", "Only authorization_code and refresh_token are supported");
    const result = await exchange(c.env.DB, secret, input, resource, Date.now());
    if (!result.ok) return oauthError(c, result.status, result.error, result.description);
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
    if (!read.form.token) return oauthError(c, 400, "invalid_request", "token is required");
    await revokeByToken(c.env.DB, read.secret, read.form.token, read.clientId);
    return c.body(null, 200, { "cache-control": "no-store" });
  });
}
