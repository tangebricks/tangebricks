import type { Hono } from "hono";
import { base64url, mac, macMatches, oauthSecret } from "./crypto.ts";
import { endOwnGrant, listConnections } from "./grants.ts";
import { fromOwnPage, readForm, signedIn } from "./http.ts";
import type { McpOAuthEnv, McpOAuthRouteOptions, SignedIn } from "./http.ts";
import { html, message, page } from "./page.ts";

/** A person's own connected apps: a small page, and the same as JSON for the app's own settings screen. */
export function registerConnectionRoutes(router: Hono<McpOAuthEnv>, options: McpOAuthRouteOptions): void {
  /** Ends it first: a failing audit trail must never keep a connection alive. */
  const end = async (db: McpOAuthEnv["Bindings"]["DB"], who: SignedIn, id: string): Promise<boolean> => {
    const ended = await endOwnGrant(db, who.userId, id);
    if (!ended) return false;
    try {
      const entry = {
        actorId: who.userId,
        action: "mcp.app_disconnected",
        targetType: "mcp_connection",
        targetId: id,
        metadata: { grantId: id, userId: who.userId },
      };
      await options.audit.record(db, ended.workspace_id, entry);
    } catch (error) {
      console.error("mcp-oauth: a connection was ended but not recorded:", error);
    }
    return true;
  };

  router.get("/mcp-oauth/connections", async (c) => {
    const who = signedIn(c);
    if (!who) return c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);
    return c.json({ connections: await listConnections(c.env.DB, who.userId, Date.now()) }, 200, { "cache-control": "no-store" });
  });

  router.delete("/mcp-oauth/connections/:id", async (c) => {
    const who = signedIn(c);
    if (!who) return c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);
    if (!(await end(c.env.DB, who, c.req.param("id")))) return c.json({ error: { code: "NOT_FOUND", message: "connection not found" } }, 404);
    return c.json({ ok: true });
  });

  router.get("/mcp-oauth/connected", async (c) => {
    const who = signedIn(c);
    if (!who) return message("Sign in first", "Sign in to this app to see the apps connected to your account.", 401);
    const secret = oauthSecret(c.env);
    if (!secret) return message("Not available", "MCP_OAUTH_SECRET is not set.", 503);
    const list = await listConnections(c.env.DB, who.userId, Date.now());
    const seal = base64url(await mac(secret, "disconnect", [who.sessionId, who.userId]));
    const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "never");
    return page(
      "Apps connected to your account",
      html`<p>${who.email}</p>
        ${
          list.length === 0
            ? html`<p>No app is connected.</p>`
            : html`<ul>
                ${list.map(
                  (g) =>
                    html`<li>
                      <strong><bdi>${g.name}</bdi></strong> <small>(the name it gave itself)</small><br />
                      Workspace: ${g.workspace.name ?? g.workspace.id}. ${g.scope === "read" ? "Read only" : "Read, and make changes"}. Access was sent to
                      ${g.sentTo}.<br />
                      Connected ${day(g.connectedAt)}, last used ${day(g.lastUsedAt)}, ends ${day(g.expiresAt)}.
                      <form method="post" action="/api/mcp-oauth/connected">
                        <input type="hidden" name="seal" value="${seal}" /><button name="id" value="${g.id}">End this connection</button>
                      </form>
                    </li>`,
                )}
              </ul>`
        }`,
    );
  });

  router.post("/mcp-oauth/connected", async (c) => {
    const secret = oauthSecret(c.env);
    const who = signedIn(c);
    const form = secret && who && fromOwnPage(c.req.raw) ? await readForm(c, 4096) : null;
    if (!secret || !who || !form || !(await macMatches(secret, "disconnect", [who.sessionId, who.userId], form.seal ?? "")))
      return message("Nothing was changed", "This answer did not come from your own page of connected apps.", 403);
    if (!(await end(c.env.DB, who, form.id ?? ""))) return message("Not found", "You have no such connection. It may have ended already.", 404);
    return new Response(null, { status: 303, headers: { location: "/api/mcp-oauth/connected", "cache-control": "no-store" } });
  });
}
